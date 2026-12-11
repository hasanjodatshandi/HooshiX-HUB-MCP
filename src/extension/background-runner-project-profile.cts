import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, parse } from "node:path";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import { runOriginalProject } from "./original-project-view.cjs";

// A fixed profile, not a way to send remote shell text to a host.
// Build and test share the same scratch filesystem. Do not mount node_modules,
// project secrets, credentials or the host home, and never install packages.
const command = "test -f /work/package.json && /tool/node/bin/npm --offline --ignore-scripts --loglevel=error run build && /tool/node/bin/npm --offline --ignore-scripts --loglevel=error run test";
export const nodeProjectProfile = "node_build_test_v1" as const;
export type NodeBuildGrant = { root: string; device: bigint; inode: bigint };
export type NodeBuildResult = {
  status: "complete" | "failed" | "interrupted";
  percent: 0 | 100;
  output: string;
};

// This function is for the local approval boundary only, not for MCP input.
export async function makeNodeBuildGrant(selectedRoot: string): Promise<NodeBuildGrant | undefined> {
  try {
    if (!isAbsolute(selectedRoot)) return;
    const root = await realpath(selectedRoot);
    if (root === parse(root).root || isProtectedDevicePath(root)) return;
    const info = await stat(root, { bigint: true });
    if (!info.isDirectory()) return;
    return { root, device: info.dev, inode: info.ino };
  } catch { return; }
}

const failed = (output: string): NodeBuildResult => ({ status: "failed", percent: 0, output });
const interrupted = (): NodeBuildResult => ({ status: "interrupted", percent: 0, output: "Project build and test interrupted" });

export async function runNodeBuildTest({
  grant, toolchain, remainsApproved, signal,
}: {
  grant: NodeBuildGrant;
  toolchain: string;
  remainsApproved: () => boolean;
  signal: AbortSignal;
}): Promise<NodeBuildResult> {
  const active = () => !signal.aborted && remainsApproved();
  if (process.platform !== "linux") return failed("Node build and test is unavailable on this platform");
  if (!active()) return interrupted();
  try {
    const current = async () => {
      const match = await makeNodeBuildGrant(grant.root);
      return active() && match?.root === grant.root &&
        match.device === grant.device && match.inode === grant.inode;
    };
    if (!await current()) return failed("Approved project folder changed");
    const runtime = await realpath(toolchain);
    if (runtime !== toolchain || !isAbsolute(runtime) || isProtectedDevicePath(runtime))
      return failed("Bundled Node toolchain unavailable");
    for (const name of ["node", "npm"]) {
      const info = await stat(join(runtime, "bin", name));
      if (!info.isFile() || (info.mode & 0o111) === 0)
        return failed("Bundled Node toolchain unavailable");
    }
    const manifest = await open(join(grant.root, "package.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await manifest.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024)
        return failed("Project package manifest unavailable");
      const data = JSON.parse((await manifest.readFile()).toString("utf8"));
      if (typeof data?.scripts?.build !== "string" || typeof data?.scripts?.test !== "string")
        return failed("Project must define npm build and test scripts");
    } finally { await manifest.close(); }
    const result = await runOriginalProject({
      root: grant.root,
      command,
      runtimeMounts: ["--ro-bind", runtime, "/tool/node", "--dir", "/tool/bin"],
      approve: current,
      stillActive: active,
      background: { signal,device:grant.device,inode:grant.inode },
    });
    if (!active() || result.error === "interrupted") return interrupted();
    if (result.exitCode === 0) return { status: "complete", percent: 100, output: "Project build and tests passed" };
    // A project script can print secrets. Do not upload arbitrary stdout/stderr.
    if ("error" in result) return failed("Isolated project execution unavailable");
    return failed("Project build or tests failed");
  } catch {
    return active() ? failed("Isolated project prerequisites unavailable") : interrupted();
  }
}
