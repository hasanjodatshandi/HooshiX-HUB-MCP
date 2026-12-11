import { z } from "zod/v4";
import type { McpTool, ToolServices } from "./register-tools.js";

type Runner = NonNullable<NonNullable<ToolServices["hub"]>["runnerJobs"]>;
type DeviceJob = { jobId: string; operation: string; status: string };
type Device = {
  ready(): DeviceJob[];
  result(jobId: string):
    | { operation: string; status: string; result?: unknown }
    | undefined;
};
const result = (value: Record<string, unknown> | undefined) => value
  ? { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value }
  : { isError: true, content: [{ type: "text" as const, text: "job_not_found" }] };

export function registerRunnerHistoryTools(
  server: Parameters<McpTool["register"]>[0],
  account: string,
  runner: Runner,
  device?: Device,
) {
  server.registerTool("background_job_list", {
    description: "List your own saved background jobs, newest first. Includes Runner jobs and finished commands queued with start_background_job. Job status is not the device connection status. Use nextBeforeJobId to continue Runner history.",
    inputSchema: z.strictObject({
      limit: z.number().int().min(1).max(50).optional(),
      beforeJobId: z.uuid().optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ limit, beforeJobId }) => {
    const page = runner.list(account, limit ?? 20, beforeJobId);
    if (!page) return result(undefined);
    const jobs = [
      ...(page?.jobs ?? []),
      ...(device?.ready() ?? []).map((job) => ({
        jobId: job.jobId,
        operation: job.operation,
        status: job.status,
        percent: null,
      })),
    ].slice(0, limit ?? 20);
    return result({
      jobs,
      nextBeforeJobId: page.nextBeforeJobId,
    });
  });

  server.registerTool("background_job_logs", {
    description: "Read a bounded history of accepted Runner reports for your own job, oldest to newest within the returned page. For a command queued with start_background_job, returns its latest saved result. Not raw terminal output beyond the stored result.",
    inputSchema: z.strictObject({ jobId: z.uuid(), limit: z.number().int().min(1).max(32).optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ jobId, limit }) => {
    const logs = runner.logs(account, jobId, limit ?? 16);
    if (logs) return result(logs);
    const job = device?.result(jobId);
    return job
      ? result({
          jobId,
          latest: {
            seq: 0,
            status: job.status,
            percent: null,
            output: JSON.stringify(job.result ?? {}),
          },
          reports: [],
          moreRetainedReports: false,
        })
      : result(undefined);
  });
}
