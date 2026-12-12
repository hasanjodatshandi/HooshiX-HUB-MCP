export const terminalJobName = "terminal_run";
const MAX_COMMAND = 16_000;
const MAX_CWD = 1024;
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 3_600_000;
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export type TerminalRequest = {
  command: string;
  cwd?: string;
  timeoutMs: number;
};
export type TerminalOutput = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
};
export type TerminalResult =
  | TerminalOutput
  | { error: "invalid_input" | "sudo_cancelled" | "spawn_failed" };

export function parseTerminalRequest(
  raw: unknown,
): TerminalRequest | undefined {
  if (!raw || typeof raw !== "object") return;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !["command", "cwd", "timeout_ms"].includes(key)))
    return;
  const { command, cwd, timeout_ms } = record;
  if (
    typeof command !== "string" ||
    !command.trim() ||
    command.length > MAX_COMMAND ||
    (cwd !== undefined &&
      (typeof cwd !== "string" || !cwd.trim() || cwd.length > MAX_CWD)) ||
    (timeout_ms !== undefined &&
      (typeof timeout_ms !== "number" ||
        !Number.isSafeInteger(timeout_ms) ||
        timeout_ms < 1000 ||
        timeout_ms > MAX_TIMEOUT_MS))
  )
    return;
  return {
    command,
    ...(typeof cwd === "string" ? { cwd } : {}),
    timeoutMs: typeof timeout_ms === "number" ? timeout_ms : DEFAULT_TIMEOUT_MS,
  };
}

export function parseTerminalResult(raw: unknown): TerminalResult | undefined {
  if (!raw || typeof raw !== "object") return;
  const record = raw as Record<string, unknown>;
  if ("error" in record) {
    return record.error === "invalid_input" ||
      record.error === "sudo_cancelled" ||
      record.error === "spawn_failed"
      ? { error: record.error }
      : undefined;
  }
  if (
    typeof record.stdout !== "string" ||
    typeof record.stderr !== "string" ||
    Buffer.byteLength(record.stdout) > MAX_OUTPUT_BYTES ||
    Buffer.byteLength(record.stderr) > MAX_OUTPUT_BYTES ||
    Buffer.byteLength(record.stdout) + Buffer.byteLength(record.stderr) >
      MAX_OUTPUT_BYTES ||
    (record.exitCode !== null && typeof record.exitCode !== "number") ||
    typeof record.timedOut !== "boolean" ||
    typeof record.truncated !== "boolean"
  )
    return undefined;
  return {
    stdout: record.stdout,
    stderr: record.stderr,
    exitCode: record.exitCode,
    timedOut: record.timedOut,
    truncated: record.truncated,
  };
}
