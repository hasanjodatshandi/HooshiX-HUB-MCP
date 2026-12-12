import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";

import {
  MAX_OUTPUT_BYTES,
  parseTerminalRequest,
  terminalJobName,
  type TerminalRequest,
  type TerminalResult,
} from "./runner/terminal-protocol.cjs";

export {
  parseTerminalRequest,
  parseTerminalResult,
  terminalJobName,
} from "./runner/terminal-protocol.cjs";
export type {
  TerminalRequest,
  TerminalResult,
  TerminalOutput,
} from "./runner/terminal-protocol.cjs";

const OUTPUT_LIMIT = MAX_OUTPUT_BYTES - 64;
// Reserve room in the 32 MB HTTP body for the result fields and job ID.
const SERIALIZED_OUTPUT_LIMIT = 32_000_000 - 1024;

function escapedByteLength(text: string) {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

function outputPrefix(text: string, bytes: number, escapedBytes: number) {
  let length = 0;
  for (const character of text) {
    bytes -= Buffer.byteLength(character);
    escapedBytes -= escapedByteLength(character);
    if (bytes < 0 || escapedBytes < 0) break;
    length += character.length;
  }
  return text.slice(0, length);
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

function stopTerminalProcess(child: ChildProcess) {
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
  };
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const taskkill = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    execFile(
      taskkill,
      ["/PID", String(child.pid), "/T", "/F"],
      {
        windowsHide: true,
        timeout: 5000,
      },
      (error) => {
        if (error) kill();
      },
    );
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    kill();
  }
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
    nonInteractiveSudo?: boolean;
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
  if (
    process.platform !== "win32" &&
    !options.nonInteractiveSudo &&
    /\bsudo\b/i.test(request.command)
  ) {
    if (!options.requestPassword) return { error: "sudo_cancelled" };
    const password = await options.requestPassword();
    if (password === undefined) return { error: "sudo_cancelled" };
    const directory = await mkdtemp(join(tmpdir(), "hooshix-sudo-"));
    try {
      await chmod(directory, 0o700);
      const passwordFile = join(directory, "password");
      askpass = join(directory, "askpass.sh");
      await writeFile(passwordFile, password + "\n", { mode: 0o600 });
      await writeFile(askpass, "#!/bin/sh\ncat " + quote(passwordFile) + "\n", {
        mode: 0o700,
      });
      env.SUDO_ASKPASS = askpass;
    } catch {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      return { error: "spawn_failed" };
    }
  }

  // The headless worker has no terminal or VS Code password prompt.
  const sudoMode =
    process.platform === "win32"
      ? undefined
      : options.nonInteractiveSudo
        ? "-k -n"
        : askpass
          ? "-A"
          : undefined;
  if (options.nonInteractiveSudo && process.platform !== "win32")
    env.SUDO_ASKPASS = "/bin/false";
  const command = sudoMode
    ? request.command.replace(
        /^(\s*(?:\/usr\/bin\/|\/bin\/)?sudo)(?=[ \t]+(?:--(?=[ \t])|[^\s-]))/,
        "$1 " + sudoMode,
      )
    : request.command;
  const { executable, args } = shellCommand(command);
  return new Promise<TerminalResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let escapedBytes = 0;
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
        void rm(directory, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      resolvePromise(result);
    };
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      return finish({ error: "spawn_failed" });
    }
    child.once("error", () => finish({ error: "spawn_failed" }));
    // One shared budget keeps stdout and stderr within the 10 MiB response.
    const append = (current: string, chunk: string) => {
      if (!chunk || truncated) return current;
      const room = OUTPUT_LIMIT - outputBytes;
      const escapedRoom = SERIALIZED_OUTPUT_LIMIT - escapedBytes;
      const bytes = Buffer.byteLength(chunk);
      const encoded = escapedByteLength(chunk);
      if (bytes <= room && encoded <= escapedRoom) {
        outputBytes += bytes;
        escapedBytes += encoded;
        return current + chunk;
      }
      truncated = true;
      return current + outputPrefix(chunk, room, escapedRoom);
    };
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    timer = setTimeout(() => {
      timedOut = true;
      if (!child) return;
      stopTerminalProcess(child);
      // Descendants may still hold a pipe open after the shell exits.
      child.stdout?.destroy();
      child.stderr?.destroy();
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
      nonInteractiveSudo: context.nonInteractiveSudo === true,
    });
    return { result, delivery() {} };
  },
};
