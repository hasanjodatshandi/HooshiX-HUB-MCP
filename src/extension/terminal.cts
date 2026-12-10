import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { runOriginalProject } from "./original-project-view.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";

export const terminalJobName = "terminal_reviewed_v2";
const hostActions = {
  gpu_status: {
    path: "/usr/bin/nvidia-smi",
    args: [
      "--query-gpu=name,memory.total,memory.used",
      "--format=csv,noheader",
    ],
  },
  ollama_models: { path: "/usr/local/bin/ollama", args: ["list"] },
} as const;
type HostAction = keyof typeof hostActions;
export type TerminalRequest =
  | { mode: "isolated"; command: string }
  | { mode: "host"; operation: HostAction }
  | { mode: "project"; projectId: string; cwd: string; command: string };
export function parseTerminalRequest(
  raw: unknown,
): TerminalRequest | undefined {
  if (typeof raw !== "object" || raw === null) return;
  const r = raw as Record<string, unknown>;
  const count = Object.keys(r).length;
  if (
    r.mode === "project" &&
    count === (r.cwd === undefined ? 3 : 4) &&
    typeof r.projectId === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(r.projectId) &&
    typeof r.command === "string" &&
    r.command.trim() &&
    r.command.length <= 1200 &&
    (r.cwd === undefined || (typeof r.cwd === "string" && r.cwd.length <= 360))
  )
    return {
      mode: "project",
      projectId: r.projectId,
      cwd: typeof r.cwd === "string" ? r.cwd : ".",
      command: r.command,
    };
  if (count !== 2) return;
  if (
    r.mode === "isolated" &&
    typeof r.command === "string" &&
    r.command.trim() &&
    r.command.length <= 1200 &&
    !/[\p{Cc}\p{Cf}]/u.test(r.command)
  )
    return { mode: "isolated", command: r.command };
  if (
    r.mode === "host" &&
    typeof r.operation === "string" &&
    Object.hasOwn(hostActions, r.operation)
  )
    return { mode: "host", operation: r.operation as HostAction };
}
// Mount only the toolchain bundled with this extension, not the user's home.
function developerRuntimeMounts(): string[] {
  const bundle = realpathSync(resolve(__dirname, "../../dev-tools"));
  const args = ["--ro-bind", bundle, "/tool/node", "--dir", "/tool/bin"];
  for (const command of ["java", "javac"]) {
    try {
      const file = realpathSync("/usr/bin/" + command);
      if (file.startsWith("/usr/lib/jvm/"))
        args.push("--symlink", file, "/tool/bin/" + command);
    } catch {
      /* JDK is optional. */
    }
  }
  return args;
}
const exec = promisify(execFile);
let busy = false;

export const reviewedTerminalJob: DeviceJobHandler = {
  name: terminalJobName,
  enabled: ({ approveTerminal, terminalEnabled }) =>
    process.platform === "linux" &&
    !!approveTerminal &&
    terminalEnabled === true,
  async run(job, context) {
    const finish = (result: Record<string, unknown>) => ({
      result,
      delivery() {},
    });
    const raw = job.operation.input as {
      request?: unknown;
      expiresAt?: unknown;
      folderGrantId?: unknown;
    } | null;
    const input = parseTerminalRequest(raw?.request);
    const expires = raw?.expiresAt;
    const current = () =>
      typeof expires === "number" &&
      Number.isSafeInteger(expires) &&
      Date.now() < expires &&
      context.canWrite?.() === true &&
      context.terminalEnabled === true;
    if (!input || !context.approveTerminal || !current())
      return finish({ error: "approval_denied" });
    if (busy) return finish({ error: "terminal_busy" });
    busy = true;
    const env = {
      PATH: "/usr/bin:/bin",
      LC_ALL: "C",
      HOME: "/tmp",
      OLLAMA_HOST: "http://127.0.0.1:11434",
    };
    const host =
      input.mode === "host" ? hostActions[input.operation] : undefined;
    const target = host
      ? "This Linux device (read only)"
      : "Temporary isolated Linux shell (bundled tools; no host project files, credentials, GPU, Docker or network)";
    const label = host
      ? [host.path, ...host.args].join(" ")
      : input.mode === "isolated"
        ? input.command
        : "";
    try {
      if (input.mode === "project") {
        if (
          typeof raw?.folderGrantId !== "string" ||
          !context.resolveProjectRead
        )
          return finish({ error: "project_execution_required" });
        const grant = {
          projectId: input.projectId,
          folderGrantId: raw.folderGrantId,
        };
        const root = await context.resolveProjectRead(grant);
        if (!root || !current())
          return finish({ error: "project_execution_required" });
        return finish(
          await runOriginalProject({
            root,
            cwd: input.cwd,
            command: input.command,
            stillActive: current,
            runtimeMounts: developerRuntimeMounts(),
            approve: async (detail) => {
              context.log(
                "HooshiX terminal: waiting for local project approval.",
              );
              const approved = await context.approveTerminal!(
                "Original project (read-only; outputs in /tmp)\nProject: " +
                  detail.root +
                  "\nFolder: " +
                  JSON.stringify(detail.cwd) +
                  "\nCommand: " +
                  detail.command,
              );
              return (
                approved &&
                current() &&
                (await context.resolveProjectRead!(grant)) === root
              );
            },
          }),
        );
      }
      context.log("HooshiX terminal: waiting for local approval.");
      if (
        !(await context.approveTerminal(target + "\nCommand: " + label)) ||
        !current()
      ) {
        context.log("HooshiX terminal: declined or expired.");
        return finish({ error: "approval_denied" });
      }
      const out = host
        ? await exec(host.path, [...host.args], {
            cwd: "/",
            env,
            timeout: 8000,
            maxBuffer: 8192,
          })
        : await exec(
            "/usr/bin/systemd-run",
            [
              "--user",
              "--scope",
              "--quiet",
              "--collect",
              "--expand-environment=no",
              "--property=TasksMax=64",
              "--property=MemoryMax=768M",
              "--property=RuntimeMaxSec=15",

              "--",
              "/usr/bin/unshare",
              "--user",
              "--map-root-user",
              "--net",
              "/usr/bin/bwrap",
              "--unshare-all",
              "--unshare-user",
              "--disable-userns",
              "--share-net",
              "--die-with-parent",
              "--new-session",
              "--cap-drop",
              "ALL",
              "--clearenv",
              "--setenv",
              "PATH",
              "/tool/node/bin:/tool/bin:/usr/bin:/bin",
              "--setenv",
              "HOME",
              "/tmp",
              "--ro-bind",
              "/usr",
              "/usr",
              "--symlink",
              "usr/bin",
              "/bin",
              "--symlink",
              "usr/lib",
              "/lib",
              "--symlink",
              "usr/lib64",
              "/lib64",
              "--proc",
              "/proc",
              "--dev",
              "/dev",
              "--tmpfs",
              "/tmp",
              ...developerRuntimeMounts(),
              "--chdir",
              "/tmp",
              "/bin/bash",
              "--noprofile",
              "--norc",
              "-c",
              label,
            ],
            {
              cwd: "/",
              env: {
                ...env,
                XDG_RUNTIME_DIR: "/run/user/" + process.getuid!(),
              },
              timeout: 18000,
              maxBuffer: 8192,
            },
          );
      return finish({ ...out, exitCode: 0, timedOut: false });
    } catch (e) {
      const error = e as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        killed?: unknown;
      };
      if (typeof error.code === "number" && host)
        return finish({
          exitCode: error.code,
          stdout: typeof error.stdout === "string" ? error.stdout : "",
          stderr: typeof error.stderr === "string" ? error.stderr : "",
          timedOut: false,
        });
      return finish({
        error: error.killed ? "terminal_timeout" : "terminal_execution_failed",
      });
    } finally {
      busy = false;
    }
  },
};

export function parseReviewedTerminalResult(raw: unknown) {
  if (typeof raw !== "object" || raw === null) return;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.error === "string" &&
    [
      "approval_denied",
      "terminal_busy",
      "terminal_execution_failed",
      "terminal_timeout",
      "project_execution_required",
      "invalid_work_folder",
      "project_too_large",
      "workspace_revoked",
      "project_view_unavailable",
      "output_limit",
      "invalid_command",
    ].includes(r.error)
  )
    return { error: r.error };
  if (
    typeof r.stdout === "string" &&
    typeof r.stderr === "string" &&
    r.stdout.length <= 8192 &&
    r.stderr.length <= 8192 &&
    typeof r.exitCode === "number" &&
    Number.isInteger(r.exitCode) &&
    typeof r.timedOut === "boolean"
  )
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
    };
}
