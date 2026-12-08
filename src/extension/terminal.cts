import { spawn } from "node:child_process";
import { formatJobLog } from "./job-log.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";

export type TerminalResult =
  | {
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
    }
  | {
      error:
        | "invalid_input"
        | "unsupported_command"
        | "sudo_cancelled"
        | "interactive_terminal_unavailable"
        | "spawn_failed"
        | "timeout";
    };

export const TERMINAL_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = TERMINAL_MAX_OUTPUT_BYTES;
export const TERMINAL_COMMAND_TIMEOUT_MS = 1000_000;
const SUDO_PROMPT_MARKER = "__HOOSHIX_SUDO_PASSWORD_REQUIRED__";

export interface SudoTerminalInput {
  sendText(text: string, addNewLine?: boolean): void;
}

export interface SudoShellExecution {
  read(): AsyncIterable<string>;
  exitCode: PromiseLike<number | undefined>;
  dispose?(): void;
}

export interface SudoShellIntegration {
  executeCommand(executable: string, args: string[]): SudoShellExecution;
}

export const isSudoCommand = (command: string) => /\bsudo\b/i.test(command);

export function parseTerminalText(raw: unknown) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Object.keys(raw).length !== 1 ||
    !Object.hasOwn(raw, "cmd")
  ) {
    return undefined;
  }

  const { cmd } = raw as { cmd: unknown };
  return typeof cmd === "string" ? { cmd } : undefined;
}

/**
 * Runs the exact requested command through the shell. The sudo prompt is
 * selected with SUDO_PROMPT so the command text is not rewritten.
 */
export function shellCommandFor(command: string) {
  return process.platform === "win32"
    ? {
        executable: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", command],
      }
    : {
        executable: "/bin/sh",
        args: [
          "-c",
          "export SUDO_PROMPT='" + SUDO_PROMPT_MARKER + "'; " + command,
        ],
      };
}

export async function executeSudoCommand(
  command: string,
  terminal: SudoTerminalInput,
  integration: SudoShellIntegration,
  requestPassword: () => PromiseLike<string | undefined>,
  timeoutMs = TERMINAL_COMMAND_TIMEOUT_MS,
): Promise<TerminalResult> {
  const { executable, args } = shellCommandFor(command);
  const execution = integration.executeCommand(executable, args);
  let transcript = "";
  let passwordForRedaction: string | undefined;
  let promptsHandled = 0;
  let cancelled = false;
  const outputTask = (async () => {
    for await (const chunk of execution.read()) {
      transcript += chunk;
      const promptCount = transcript.split(SUDO_PROMPT_MARKER).length - 1;
      while (promptsHandled < promptCount) {
        promptsHandled++;
        if (promptsHandled > 3) {
          cancelled = true;
          terminal.sendText("\u0003", false);
          break;
        }
        let password: string | undefined;
        try {
          password = await requestPassword();
        } catch {
          password = undefined;
        }
        if (password === undefined) {
          cancelled = true;
          terminal.sendText("\u0003", false);
          break;
        }
        passwordForRedaction = password;
        terminal.sendText(password, true);
        password = undefined;
      }
    }
  })();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timed out");
  const exitCode = await Promise.race([
    Promise.resolve(execution.exitCode),
    new Promise<typeof timedOut>((resolve) => {
      timeout = setTimeout(() => {
        terminal.sendText("\u0003", false);
        resolve(timedOut);
      }, timeoutMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (exitCode === timedOut) {
    execution.dispose?.();
    void outputTask.catch(() => undefined);
    return { error: "timeout" };
  }
  try {
    await outputTask;
  } catch {
    return { error: "spawn_failed" };
  }
  if (cancelled) return { error: "sudo_cancelled" };
  const stdout = transcript
    .split(SUDO_PROMPT_MARKER)
    .join("")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, "");
  return {
    stdout: passwordForRedaction
      ? stdout.split(passwordForRedaction).join("[redacted]")
      : stdout,
    stderr: "",
    exitCode: typeof exitCode === "number" ? exitCode : null,
    timedOut: false,
  };
}

export function parseTerminalResult(raw: unknown): TerminalResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const result = raw as Record<string, unknown>;
  if ("error" in result) {
    return result.error === "invalid_input" ||
      result.error === "unsupported_command" ||
      result.error === "sudo_cancelled" ||
      result.error === "interactive_terminal_unavailable" ||
      result.error === "spawn_failed" ||
      result.error === "timeout"
      ? {
          error: result.error as Extract<
            TerminalResult,
            { error: string }
          >["error"],
        }
      : undefined;
  }
  if (
    typeof result.stdout !== "string" ||
    typeof result.stderr !== "string" ||
    (result.exitCode !== null && typeof result.exitCode !== "number") ||
    typeof result.timedOut !== "boolean"
  )
    return undefined;
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
  };
}

function executeShellCommand(
  cmd: string,
  options: { timeoutMs?: number; cwd?: string } = {},
): Promise<TerminalResult> {
  const timeoutMs = options.timeoutMs ?? TERMINAL_COMMAND_TIMEOUT_MS;
  const isWindows = process.platform === "win32";

  // روی ویندوز cmd.exe، روی یونیکس/مک sh
  const shell = isWindows ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const shellArgs = isWindows ? ["/d", "/s", "/c", cmd] : ["-c", cmd];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const child = spawn(shell, shellArgs, {
      cwd: options.cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (result: TerminalResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      stdoutBytes += chunk.length;
      stdout += chunk.toString("utf8");
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n...[truncated]";
        child.kill("SIGKILL");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      stderrBytes += chunk.length;
      stderr += chunk.toString("utf8");
      if (stderrBytes > MAX_OUTPUT_BYTES) {
        stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n...[truncated]";
      }
    });

    child.on("error", (err) => {
      stderr += `\n[spawn error] ${err.message}`;
      finish({ error: "spawn_failed" });
    });

    child.on("close", (code) => {
      if (timedOut) {
        finish({ error: "timeout" });
      } else {
        finish({
          stdout,
          stderr,
          exitCode: code,
          timedOut: false,
        });
      }
    });
  });
}

export const terminalShellCommandDeviceJob: DeviceJobHandler = {
  name: "terminal_shell_command",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, context) {
    const started = Date.now();
    const log = (label: string, elapsed?: number) =>
      context.log(
        formatJobLog(
          "terminal_shell_command",
          label,
          job.id,
          "cmd",
          "",
          undefined,
          elapsed,
        ),
      );

    log("Request received from ChatGPT via the hub");

    const parsed = parseTerminalText(job.operation.input);
    const result = !parsed
      ? { error: "invalid_input" as const }
      : isSudoCommand(parsed.cmd)
        ? context.runSudoCommand
          ? await context.runSudoCommand(parsed.cmd)
          : { error: "interactive_terminal_unavailable" as const }
        : await executeShellCommand(parsed.cmd, {
            ...(context.workFolder ? { cwd: context.workFolder } : {}),
          });

    log(
      "error" in result
        ? "Command failed: " + result.error
        : "Command finished successfully",
      Date.now() - started,
    );

    return {
      result,
      delivery(stage) {
        log(
          stage === "sent"
            ? "Result accepted by the hub for ChatGPT"
            : stage === "not_sent"
              ? "Result not sent"
              : "Hub did not confirm receipt of result",
        );
      },
    };
  },
};
