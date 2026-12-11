import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";

export const terminalJobName = "terminal_run";
const MAX_COMMAND = 16_000;
const MAX_CWD = 1024;
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const OUTPUT_LIMIT = MAX_OUTPUT_BYTES - 64;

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

export function parseTerminalRequest(raw: unknown): TerminalRequest | undefined {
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
    timeoutMs:
      typeof timeout_ms === "number" ? timeout_ms : DEFAULT_TIMEOUT_MS,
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
    Buffer.byteLength(record.stdout) + Buffer.byteLength(record.stderr) > MAX_OUTPUT_BYTES ||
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

function shellCommand(command: string) {
  if (process.platform === "win32")
    return {
      executable: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
    };
  const shell =
    process.env.SHELL && isAbsolute(process.env.SHELL)
      ? process.env.SHELL
      : existsSync("/bin/bash")
        ? "/bin/bash"
        : "/bin/sh";
  return { executable: shell, args: ["-c", command] };
}

function quote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Runs the exact command through the platform shell. There is no command
 * allow-list and no sandbox. When the command mentions sudo, the caller is
 * asked for the password and a private askpass helper supplies it.
 */
export async function runTerminalCommand(
  request: TerminalRequest,
  options: {
    defaultCwd?: string | undefined;
    requestPassword?: (() => Promise<string | undefined>) | undefined;
  } = {},
): Promise<TerminalResult> {
  const base = options.defaultCwd || homedir();
  const cwd = request.cwd
    ? isAbsolute(request.cwd)
      ? request.cwd
      : resolve(base, request.cwd)
    : base;
  try {
    if (!(await stat(cwd)).isDirectory()) return { error: "invalid_input" };
  } catch {
    return { error: "invalid_input" };
  }

  let askpass: string | undefined;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32" && /\bsudo\b/i.test(request.command)) {
    if (!options.requestPassword) return { error: "sudo_cancelled" };
    const password = await options.requestPassword();
    if (password === undefined) return { error: "sudo_cancelled" };
    const directory = await mkdtemp(join(tmpdir(), "hooshix-sudo-"));
    try {
      await chmod(directory, 0o700);
      const passwordFile = join(directory, "password");
      askpass = join(directory, "askpass.sh");
      await writeFile(passwordFile, password + "\n", { mode: 0o600 });
      await writeFile(
        askpass,
        "#!/bin/sh\ncat " + quote(passwordFile) + "\n",
        { mode: 0o700 },
      );
      env.SUDO_ASKPASS = askpass;
      env.SUDO_ASKPASS_REQUIRE = "force";
    } catch {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      return { error: "spawn_failed" };
    }
  }

  const { executable, args } = shellCommand(request.command);
  return new Promise<TerminalResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (result: TerminalResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (askpass) {
        const directory = join(askpass, "..");
        void rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
      resolvePromise(result);
    };
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      return finish({ error: "spawn_failed" });
    }
    child.once("error", () => finish({ error: "spawn_failed" }));
    // One shared budget keeps stdout and stderr within the 10 MiB response.
    const append = (current: string, chunk: Buffer) => {
      const room = OUTPUT_LIMIT - outputBytes;
      if (room <= 0) {
        truncated = true;
        return current;
      }
      const part = chunk.length <= room ? chunk : chunk.subarray(0, room);
      if (part.length < chunk.length) truncated = true;
      outputBytes += part.length;
      return current + part.toString("utf8");
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGKILL");
      } catch {
        /* Already stopped. */
      }
    }, request.timeoutMs);
    const marker = "\n...[truncated]";
    child.once("close", (code) =>
      finish({
        stdout: truncated ? stdout + marker : stdout,
        stderr,
        exitCode: code,
        timedOut,
        truncated,
      }),
    );
  });
}

export const terminalRunDeviceJob: DeviceJobHandler = {
  name: terminalJobName,
  enabled: () => true,
  async run(job, context) {
    const request = parseTerminalRequest(job.operation.input);
    if (!request) return { result: { error: "invalid_input" }, delivery() {} };
    const result = await runTerminalCommand(request, {
      defaultCwd: context.workFolder,
      requestPassword: context.requestSudoPassword,
    });
    return { result, delivery() {} };
  },
};
