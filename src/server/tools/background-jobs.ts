/**
 * Exposes background job submission and result lookup as MCP tools.
 * Only exposes these tools when the account can run a registered background
 * operation. The hub queue handles delivery and execution happens on the device.
 */
import { z } from "zod/v4";
import { backgroundOperations } from "../job-operations.js";
import type { McpTool } from "./register-tools.js";

function reportError(code: string) {
  return { isError: true, content: [{ type: "text" as const, text: code }] };
}

export const backgroundJobsToolset: McpTool = {
  audience: "authenticated",
  register(server, { subject, scopes, services }) {
    const hub = services.hub;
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
          description: "Cancel an authorized queued job or request verified termination of an active job.",
          inputSchema: z.strictObject({ jobId: z.uuid() }),
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        },
        async ({ jobId }) => {
          const job = hub.backgroundJobResult?.(subject, jobId);
          const definition = job && backgroundOperations.get(job.operation);
          if (!definition || !scopes?.includes(definition.scope)) return reportError("job_not_found");
          const cancellation = hub.cancelBackgroundJob?.(subject, jobId);
          if (!cancellation) return reportError("job_not_found");
          return {
            content: [{ type: "text", text: "Job cancellation status: " + cancellation.status }],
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
        const report = z.object({
          percent: z.number().int().min(0).max(100).optional(),
          stage: z.string().min(1).max(80).optional(),
          latestOutput: z.string().max(512).optional(),
        }).safeParse("progress" in job ? job.progress : undefined);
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
