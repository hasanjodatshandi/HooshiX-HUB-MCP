import { constants } from "node:fs";
import { open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { spawn } from "node:child_process";
const deny =
  /^(?:\.|node_modules$|target$|dist$|build$|venv$)|(?:^|[_.-])(?:secrets?|credentials?|tokens?|passwords?|private[_-]?keys?)(?:[_.-]|$)|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const hidden = /[\p{Cc}\p{Cf}]/u;
const bashGuard =
  'last=$1; shift; for ((fd=3;fd<=last;fd++)); do eval "exec ${fd}<&-"; done; cd -- "$1" || exit 78; exec /bin/bash --noprofile --norc -c "$2"';
export async function runOriginalProject({
  root,
  cwd = ".",
  command,
  approve,
  stillActive = () => true,
  runtimeMounts = [],
  background,
}: {
  root: string;
  cwd?: string;
  command: string;
  approve: (d: {
    mode: string;
    root: string;
    cwd: string;
    command: string;
  }) => Promise<boolean>;
  stillActive?: () => boolean;
  runtimeMounts?: string[];
  background?: { signal: AbortSignal; device: bigint; inode: bigint };
}): Promise<Record<string, unknown>> {
  if (
    typeof command !== "string" ||
    !command.trim() ||
    command.length > 1200 ||
    hidden.test(command)
  )
    return { error: "invalid_command" };
  if (
    typeof cwd !== "string" ||
    cwd.length > 360 ||
    (cwd !== "." &&
      cwd
        .split("/")
        .some(
          (s) =>
            !s || s === "." || s === ".." || deny.test(s) || hidden.test(s),
        ))
  )
    return { error: "invalid_work_folder" };
  if (!stillActive()) return { error: "workspace_revoked" };
  const canonical = await realpath(root);
  if (canonical !== resolve(root) || canonical === "/")
    return { error: "invalid_work_folder" };
  const fds: FileHandle[] = [],
    dirs = new Set(["."]);
  const bindings: string[] = [];
  try {
    if (
      (await approve({
        mode: "project_read_only",
        root: canonical,
        cwd,
        command,
      })) !== true ||
      !stillActive() ||
      (await realpath(root)) !== canonical
    )
      return { error: "approval_denied" };
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
    let visited = 0;
    async function walk(dir: FileHandle, base: string, depth: number) {
      if (depth > 16) throw Error("project_too_large");
      const pin = "/proc/self/fd/" + dir.fd;
      for (const e of await readdir(pin, { withFileTypes: true })) {
        if (!stillActive()) throw Error("workspace_revoked");
        if (++visited > 600) throw Error("project_too_large");
        if (deny.test(e.name) || hidden.test(e.name)) continue;
        const source = join(pin, e.name),
          name = base === "." ? e.name : base + "/" + e.name;
        if (e.isDirectory()) {
          const next = await open(source, flags | constants.O_DIRECTORY);
          dirs.add(name);
          try {
            await walk(next, name, depth + 1);
          } finally {
            await next.close();
          }
        } else if (e.isFile()) {
          const file = await open(source, flags | constants.O_NONBLOCK);
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1) {
            await file.close();
            continue;
          }
          if (fds.length >= 128) {
            await file.close();
            throw Error("project_too_large");
          }
          fds.push(file);
          bindings.push(
            "--ro-bind",
            "/proc/self/fd/" + (fds.length + 2),
            "/work/" + name,
          );
        }
      }
    }
    const dh = await open(canonical, flags | constants.O_DIRECTORY);
    try {
      if (background) {
        const pinned = await dh.stat({ bigint: true });
        if (pinned.dev !== background.device || pinned.ino !== background.inode)
          return { error: "workspace_revoked" };
      }
      await walk(dh, ".", 0);
    } finally {
      await dh.close();
    }
    if (
      !dirs.has(cwd) ||
      relative(canonical, resolve(canonical, cwd)).startsWith("..")
    )
      return { error: "invalid_work_folder" };
    if (!stillActive()) return { error: "workspace_revoked" };
    const args = [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--expand-environment=no",
      "--property=TasksMax=64",
      "--property=MemoryMax=768M",
      background
        ? "--property=RuntimeMaxSec=120"
        : "--property=RuntimeMaxSec=15",
      "--",
      ...(background
        ? []
        : ["/usr/bin/unshare", "--user", "--map-root-user", "--net"]),
      "/usr/bin/bwrap",
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      ...(background ? ["--unshare-net"] : ["--share-net"]),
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
      "--size",
      background ? "67108864" : "16777216",
      "--tmpfs",
      "/tmp",
      "--size",
      "1048576",
      "--tmpfs",
      "/work",
      ...runtimeMounts,
    ];
    for (const name of dirs)
      if (name !== ".") args.push("--dir", "/work/" + name);
    args.push(
      ...bindings,
      "--remount-ro",
      "/work",
      "--chdir",
      "/work",
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-c",
      bashGuard,
      "fixture",
      String(fds.length + 2),
      cwd,
      command,
    );
    return await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/systemd-run", args, {
        env: { XDG_RUNTIME_DIR: "/run/user/" + process.getuid!() },
        cwd: "/",
        stdio: ["ignore", "pipe", "pipe", ...fds.map((f) => f.fd)],
      });
      let out = "",
        err = "",
        limited = false;
      const cancel = () => child.kill("SIGKILL");
      background?.signal.addEventListener("abort", cancel, { once: true });
      if (background?.signal.aborted) cancel();
      const cleanup = () =>
        background?.signal.removeEventListener("abort", cancel);
      for (const [stream, isOut] of [
        [child.stdout, true],
        [child.stderr, false],
      ] as const)
        stream!.on("data", (buf: Buffer) => {
          if (limited || background) return; // Background exposes fixed summaries, not script output.
          if (out.length + err.length + buf.length > 8192) {
            limited = true;
            child.kill();
            return;
          }
          if (isOut) out += buf.toString();
          else err += buf.toString();
        });
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });
      child.once("close", (code) => {
        cleanup();
        resolve(
          background?.signal.aborted
            ? { error: "interrupted" }
            : limited
              ? { error: "output_limit" }
              : {
                  exitCode: code ?? 1,
                  stdout: out,
                  stderr: err,
                  timedOut: false,
                },
        );
      });
    });
  } catch (e) {
    const name = e instanceof Error ? e.message : "";
    return {
      error: ["project_too_large", "workspace_revoked"].includes(name)
        ? name
        : "project_view_unavailable",
    };
  } finally {
    await Promise.allSettled(fds.map((f) => f.close()));
  }
}
