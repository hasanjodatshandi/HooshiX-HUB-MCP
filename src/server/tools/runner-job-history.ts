import { z } from "zod/v4";
import type { McpTool, ToolServices } from "./register-tools.js";

type Runner = NonNullable<NonNullable<ToolServices["hub"]>["runnerJobs"]>;
const result = (value: Record<string, unknown> | undefined) => value
  ? { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value }
  : { isError: true, content: [{ type: "text" as const, text: "job_not_found" }] };

export function registerRunnerHistoryTools(
  server: Parameters<McpTool["register"]>[0],
  account: string,
  runner: Runner,
) {
  server.registerTool("background_job_list", {
    description: "List your own saved Runner jobs, newest first. Job status is not the device connection status. Use nextBeforeJobId to continue.",
    inputSchema: z.strictObject({
      limit: z.number().int().min(1).max(50).optional(),
      beforeJobId: z.uuid().optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ limit, beforeJobId }) => result(runner.list(account, limit ?? 20, beforeJobId)));

  server.registerTool("background_job_logs", {
    description: "Read a bounded history of accepted Runner reports for your own job, oldest to newest within the returned page. Shows the latest saved status even for older jobs with no report history. Not raw terminal output.",
    inputSchema: z.strictObject({ jobId: z.uuid(), limit: z.number().int().min(1).max(32).optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ jobId, limit }) => result(runner.logs(account, jobId, limit ?? 16)));
}
