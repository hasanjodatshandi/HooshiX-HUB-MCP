import { z } from "zod/v4";
import { MCP_TERMINAL_SCOPE } from "../../mcp-access.js";
import type { McpTool } from "./register-tools.js";

// Each accepted command is an exact, bounded diagnostic. Never concatenate caller input.
const command = z.enum(["node --version", "npm --version", "git --version"]);
const MAX_STAGES = 4;
const MAX_STREAM_BYTES = 4096;
const schema = z.strictObject({
  command: command.optional(),
  commands: z.array(command).min(1).max(MAX_STAGES).optional(),
  mode: z.enum(["sequential", "parallel"]).optional(),
  stopOnFailure: z.boolean().optional(),
  onSuccess: command.optional(),
  onFailure: command.optional(),
});
type Command = z.infer<typeof command>;
type Outcome = { error: string } | {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
};
type Run = (value: Command) => Promise<Outcome>;
type Stage = {
  command: Command;
  status: "complete" | "failed" | "timed_out" | "not_confirmed" | "skipped";
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  truncated?: boolean;
  reason?: string;
};

function bounded(value: string) {
  const bytes = Buffer.from(value);
  return { text: bytes.subarray(0, MAX_STREAM_BYTES).toString("utf8"), truncated: bytes.length > MAX_STREAM_BYTES };
}

async function execute(value: Command, run: Run): Promise<Stage> {
  try {
    const result = await run(value);
    if ("error" in result) return { command: value, status: "not_confirmed", reason: result.error };
    const out = bounded(result.stdout);
    const err = bounded(result.stderr);
    const status = result.timedOut ? "timed_out"
      : result.exitCode === null ? "not_confirmed"
      : result.exitCode === 0 ? "complete" : "failed";
    return { command: value, status, exitCode: result.exitCode, stdout: out.text, stderr: err.text,
      truncated: out.truncated || err.truncated };
  } catch {
    return { command: value, status: "not_confirmed", reason: "device_result_unavailable" };
  }
}

function skipped(value: Command, reason: string): Stage {
  return { command: value, status: "skipped", reason };
}

function summarize(mode: string, results: Stage[]) {
  // A known nonzero exit is deliberately distinct from an unknown device outcome.
  const relevant = results.filter((result) => result.status !== "skipped");
  const status = relevant.some((result) => result.status === "not_confirmed") ? "not_confirmed"
    : relevant.some((result) => result.status === "timed_out") ? "timed_out"
    : relevant.some((result) => result.status === "failed") ? "failed" : "complete";
  return { mode, status, results };
}

export async function executeTerminalCommand(raw: unknown, run: Run) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { error: "invalid_input" } as const;
  const { command: single, commands, mode, stopOnFailure, onSuccess, onFailure } = parsed.data;
  if (commands) {
    if (single || onSuccess || onFailure || (mode === "parallel" && stopOnFailure !== undefined))
      return { error: "invalid_input" } as const;
    if (mode === "parallel") {
      const results = await Promise.all(commands.map((value) => execute(value, run)));
      return summarize("parallel", results);
    }
    const results: Stage[] = [];
    let stop: string | undefined;
    for (const value of commands) {
      const result = stop ? skipped(value, stop) : await execute(value, run);
      results.push(result);
      if (result.status === "not_confirmed" || result.status === "timed_out")
        stop = "previous_outcome_not_confirmed";
      else if (result.status === "failed" && stopOnFailure !== false) stop = "previous_command_failed";
    }
    return summarize("sequential", results);
  }
  if (!single || mode || stopOnFailure !== undefined) return { error: "invalid_input" } as const;
  const first = await execute(single, run);
  if (!onSuccess && !onFailure) return summarize("single", [first]);
  const results = [first];
  if (onSuccess) results.push(first.status === "complete"
    ? await execute(onSuccess, run) : skipped(onSuccess, "success_condition_not_met"));
  if (onFailure) results.push(first.status === "failed"
    ? await execute(onFailure, run) : skipped(onFailure, "failure_condition_not_met"));
  return summarize("conditional", results);
}

export const terminalCommandTool: McpTool = {
  audience: "authenticated",
  scope: MCP_TERMINAL_SCOPE,
  register(server, { subject, services }) {
    const run = services.hub?.runTerminal;
    if (!run) return;
    server.registerTool("terminal_command", {
      description: "Run built-in read-only version diagnostics on the approved device workspace. Use command alone for one command, commands for sequential or parallel execution, or command with onSuccess/onFailure for a conditional step. A failure branch requires a confirmed nonzero exit. No arbitrary shell, environment variables, or interactive input.",
      inputSchema: schema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [MCP_TERMINAL_SCOPE] }] },
    }, async (input) => {
      const result = await executeTerminalCommand(input, (cmd) => run(subject, { cmd }));
      return {
        ...("error" in result || result.status !== "complete" ? { isError: true } : {}),
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    });
  },
};
