import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";

export type DeviceWorkFolderChoice =
  | { mode: "workspace" }
  | { mode: "custom"; path: string }
  | { mode: "disabled" };

// Returns true for the root itself or a path below it; compares paths without opening files.
function inside(root: string, candidate: string) {
  const part = relative(root, candidate);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part))
  );
}

// Identifies protected system paths and their descendants for the current OS.
// Selecting a broad work folder does not grant access to these locations.
export function isProtectedDevicePath(candidate: string) {
  const protectedFolders =
    process.platform === "win32"
      ? [
          process.env.SystemRoot,
          process.env.ProgramFiles,
          process.env.ProgramData,
        ]
      : process.platform === "darwin"
        ? ["/System", "/Library", "/private/etc", "/dev"]
        : ["/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/var/lib"];
  return protectedFolders.some((folder) => folder && inside(folder, candidate));
}

/**
 * Flags filesystem roots, home or its ancestors, and mount points as broad.
 * Treats an unknown path as broad too. Callers use this for warnings and
 * workspace defaults; this function does not grant access.
 */
export async function isBroadDeviceFolder(root: string) {
  if (dirname(root) === root) return true;
  try {
    const home = await realpath(homedir());
    if (inside(root, home)) return true;
    const [folder, parent] = await Promise.all([
      lstat(root),
      lstat(dirname(root)),
    ]);
    return folder.dev !== parent.dev;
  } catch {
    return true;
  }
}

/**
 * Resolves the approved working directory for local device tools.
 * Uses the explicitly selected folder or a single approved workspace folder.
 * Returns undefined if access is disabled or the path is invalid or protected.
 * Does not create folders, change the workspace, or read file contents.
 */
export async function resolveDeviceWorkFolder(
  choice: DeviceWorkFolderChoice | undefined,
  workspaceFolders: readonly string[],
): Promise<string | undefined> {
  if (!choice || choice.mode === "disabled") return undefined;
  const path =
    choice.mode === "custom"
      ? choice.path
      : workspaceFolders.length === 1
        ? workspaceFolders[0]
        : undefined;
  if (
    !path ||
    !isAbsolute(path) ||
    (process.platform === "win32" && path.startsWith("\\\\"))
  )
    return undefined;
  try {
    const root = await realpath(path);
    if (isProtectedDevicePath(root)) return undefined;
    // Broad folders must be picked explicitly, never inherited from a workspace.
    if (choice.mode === "workspace" && (await isBroadDeviceFolder(root)))
      return undefined;
    return (await lstat(root)).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}
