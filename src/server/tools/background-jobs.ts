/**
 * Exposes background job submission and result lookup as MCP tools.
 * Only exposes these tools when the account can run a registered background
 * operation. The hub queue handles delivery and execution happens on the device.
 */
import { z } from "zod/v4";
import { MCP_RUNNER_RUN } from "../../mcp-access.js";
import { backgroundOperations } from "../job-operations.js";
import { registerRunnerHistoryTools } from "./runner-job-history.js";
import type { McpTool } from "./register-tools.js";

function reportError(code: string) {
  return { isError: true, content: [{ type: "text" as const, text: code }] };
}

export const backgroundJobsToolset: McpTool = {
  audience: "authenticated",
  register(server, { subject, scopes, services }) {
    const hub = services.hub;
    if (hub?.runnerJobs) {
      if (!scopes?.includes(MCP_RUNNER_RUN)) return;
      const runner = hub.runnerJobs;
      registerRunnerHistoryTools(server, subject, runner, {
        ready: () => hub.readyBackgroundJobs?.(subject) ?? [],
        result: (jobId) => hub.backgroundJobResult?.(subject, jobId),
      });
      server.registerTool(
        "start_background_job",
        {
          description:
            "Queue any shell command on the connected device and return a jobId immediately. The command runs asynchronously through the same terminal handler as the terminal tool (including the VS Code sudo password prompt). Use background_job_result with the jobId to read the output. The legacy validate_sample_data operation is still accepted.",
          inputSchema: z.strictObject({
            command: z.string().min(1).max(16_000).optional(),
            cwd: z.string().min(1).max(1024).optional(),
            timeout_ms: z.number().int().min(1_000).max(3_600_000).optional(),
            operation: z.literal("validate_sample_data").optional(),
            input: z.strictObject({
              requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
            }).optional(),
          }).refine(
            (value) => Boolean(value.command) !== Boolean(value.operation),
            "Provide either command or the legacy sample operation.",
          ),
          annotations: {
            readOnlyHint: false,
            idempotentHint: false,
            destructiveHint: true,
          },
        },
        async (raw) => {
          if (raw.command) {
            const job = hub.submitBackgroundCommand?.(subject, {
              command: raw.command,
              ...(raw.cwd ? { cwd: raw.cwd } : {}),
              ...(raw.timeout_ms ? { timeout_ms: raw.timeout_ms } : {}),
            });
            if (!job || "error" in job)
              return reportError(
                job && "error" in job ? job.error : "device_unavailable",
              );
            return {
              content: [
                {
                  type: "text",
                  text:
                    "Background command accepted as " +
                    job.jobId +
                    ". Use background_job_result to check it.",
                },
              ],
              structuredContent: job,
            };
          }
          const legacy = raw as {
            operation: "validate_sample_data";
            input: { requestId: string };
          };
          const job = runner.submit(
            subject,
            legacy.input.requestId,
            legacy.operation,
          );
          if (!job)
            return reportError("runner_unavailable_or_request_conflict");
          return {
            content: [
              {
                type: "text",
                text:
                  "Runner accepted job " +
                  job.id +
                  ". Use background_job_result to check it.",
              },
            ],
            structuredContent: {
              jobId: job.id,
              operation: legacy.operation,
              status: "accepted",
            },
          };
        },
      );
      server.registerTool(
        "cancel_background_job",
        {
          description:
            "Cancel a queued job or request cancellation of a running job. Check the result until it is confirmed.",
          inputSchema: z.strictObject({ jobId: z.uuid() }),
          annotations: {
            readOnlyHint: false,
            idempotentHint: true,
            destructiveHint: true,
          },
        },
        async ({ jobId }) => {
          const job = runner.cancel(subject, jobId);
          if (!job) return reportError("job_not_found");
          return {
            content: [
              { type: "text", text: "Runner cancellation: " + job.status },
            ],
            structuredContent: { jobId, status: job.status },
          };
        },
      );
      server.registerTool(
        "background_job_result",
        {
          description:
            "Read the saved status and latest report for one of your jobs.",
          inputSchema: z.strictObject({ jobId: z.uuid() }),
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        async ({ jobId }) => {
          const job = runner.result(subject, jobId);
          if (job) {
            const value = {
              jobId,
              status: job.status,
              percent: job.percent,
              latestOutput: job.output,
            };
            return {
              content: [{ type: "text", text: JSON.stringify(value) }],
              structuredContent: value,
            };
          }
          const device = hub.backgroundJobResult?.(subject, jobId);
          if (!device) return reportError("job_not_found");
          const value = {
            jobId,
            operation: device.operation,
            status: device.status,
            ...("result" in device ? { result: device.result } : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
          };
        },
      );
      return;
    }
    if (!hub?.submitBackgroundJob || !hub.backgroundJobResult) return;
    if (
      ![...backgroundOperations.values()].some(({ scope }) =>
        scopes?.includes(scope),
      )
    )
      return;
    // Check the operation, input, and account scope, then return a job ID without waiting for the result.
    server.registerTool(
      "start_background_job",
      {
        description:
          "Queue an authorized device operation and immediately return a jobId. Use background_job_result to check it.",
        inputSchema: {
          operation: z.string().max(80),
          input: z.record(z.string(), z.unknown()),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async ({ operation, input }) => {
        const definition = backgroundOperations.get(operation);
        if (!definition || !scopes?.includes(definition.scope))
          return reportError("operation_not_available");
        const work = definition.parse(input);
        if (!work) return reportError("invalid_job_input");
        const job = hub.submitBackgroundJob?.(subject, work);
        if (!job) return reportError("device_unavailable_or_queue_full");
        return {
          content: [
            {
              type: "text",
              text:
                "Job accepted. Call background_job_result with jobId " +
                job.jobId +
                ".",
            },
          ],
          structuredContent: job,
        };
      },
    );
    // Only executors with verified cancellation semantics expose this tool.
    if (hub.cancelBackgroundJob) {
      server.registerTool(
        "cancel_background_job",
        {
          description:
            "Cancel an authorized queued job or request verified termination of an active job.",
          inputSchema: z.strictObject({ jobId: z.uuid() }),
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
          },
        },
        async ({ jobId }) => {
          const job = hub.backgroundJobResult?.(subject, jobId);
          const definition = job && backgroundOperations.get(job.operation);
          if (!definition || !scopes?.includes(definition.scope))
            return reportError("job_not_found");
          const cancellation = hub.cancelBackgroundJob?.(subject, jobId);
          if (!cancellation) return reportError("job_not_found");
          return {
            content: [
              {
                type: "text",
                text: "Job cancellation status: " + cancellation.status,
              },
            ],
            structuredContent: { jobId, ...cancellation },
          };
        },
      );
    }
    // Return status or result for an authorized job ID; without an ID, list finished jobs.
    server.registerTool(
      "background_job_result",
      {
        description:
          "Check an authorized background job by jobId. Omit jobId to list your finished job IDs without their content.",
        inputSchema: { jobId: z.uuid().optional() },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async ({ jobId }) => {
        if (!jobId) {
          const jobs = (hub.readyBackgroundJobs?.(subject) ?? []).filter(
            ({ operation }) => {
              const definition = backgroundOperations.get(operation);
              return definition && scopes?.includes(definition.scope);
            },
          );
          return {
            content: [{ type: "text", text: JSON.stringify(jobs) }],
            structuredContent: { jobs },
          };
        }
        const job = hub.backgroundJobResult?.(subject, jobId);
        const definition = job && backgroundOperations.get(job.operation);
        if (!job || !definition || !scopes?.includes(definition.scope))
          return reportError("job_not_found");
        // A runner can report progress before it has a final result.
        const report = z
          .object({
            percent: z.number().int().min(0).max(100).optional(),
            stage: z.string().min(1).max(80).optional(),
            latestOutput: z.string().max(512).optional(),
          })
          .safeParse("progress" in job ? job.progress : undefined);
        const metadata = {
          jobId,
          operation: job.operation,
          status: job.status,
          ...(report.success ? { progress: report.data } : {}),
        };
        if (!("result" in job))
          return {
            content: [
              {
                type: "text",
                text: "Job is " + job.status + ". Check again later.",
              },
            ],
            structuredContent: metadata,
          };
        const reply = definition.formatResult(job.result);
        return {
          ...reply,
          structuredContent: {
            ...metadata,
            ...("structuredContent" in reply ? reply.structuredContent : {}),
          },
        };
      },
    );
  },
};
