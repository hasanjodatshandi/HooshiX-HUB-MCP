import { z } from "zod/v4";
import type { McpTool, ToolServices } from "./register-tools.js";

type Runner = NonNullable<NonNullable<ToolServices["hub"]>["runnerJobs"]>;
type DeviceJob = { jobId: string; operation: string; status: string };
type Device = {
  ready(): DeviceJob[] | Promise<DeviceJob[]>;
  result(
    jobId: string,
  ):
    | { operation: string; status: string; result?: unknown }
    | undefined
    | Promise<
        { operation: string; status: string; result?: unknown } | undefined
      >;
};
const result = (value: Record<string, unknown> | undefined) =>
  value
    ? {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        structuredContent: value,
      }
    : {
        isError: true,
        content: [{ type: "text" as const, text: "job_not_found" }],
      };

export function registerRunnerHistoryTools(
  server: Parameters<McpTool["register"]>[0],
  account: string,
  runner: Runner,
  device?: Device,
) {
  server.registerTool(
    "background_job_list",
    {
      description:
        "List your saved Runner jobs followed by finished background commands, with the newest jobs first in each group. Use nextBeforeJobId to continue the list. Job status is separate from the device connection status.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(50).optional(),
        beforeJobId: z.uuid().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit, beforeJobId }) => {
      const size = limit ?? 20;
      const finished = (await device?.ready()) ?? [];
      const commandIndex = beforeJobId
        ? finished.findIndex(({ jobId }) => jobId === beforeJobId)
        : -1;
      const page =
        commandIndex === -1
          ? await runner.list(account, size, beforeJobId)
          : { jobs: [], nextBeforeJobId: null };
      if (!page) return result(undefined);
      const remaining = size - page.jobs.length;
      const commands = finished.slice(
        commandIndex + 1,
        commandIndex + 1 + remaining,
      );
      const jobs = [
        ...page.jobs,
        ...commands.map(({ jobId, operation, status }) => ({
          jobId,
          operation,
          status,
          percent: null,
        })),
      ];
      return result({
        jobs,
        nextBeforeJobId:
          page.nextBeforeJobId ??
          (finished.length - commandIndex - 1 > remaining
            ? (jobs.at(-1)?.jobId ?? null)
            : null),
      });
    },
  );

  server.registerTool(
    "background_job_logs",
    {
      description:
        "Read a bounded history of accepted Runner reports for your own job, oldest to newest within the returned page. For a command queued with start_background_job, returns its latest saved result. Not raw terminal output beyond the stored result.",
      inputSchema: z.strictObject({
        jobId: z.uuid(),
        limit: z.number().int().min(1).max(32).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ jobId, limit }) => {
      const logs = await runner.logs(account, jobId, limit ?? 16);
      if (logs) return result(logs);
      const job = await device?.result(jobId);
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
    },
  );
}
