import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import { dirname, win32 } from "node:path";

const credentialPattern = /^[A-Za-z0-9_-]{43}$/;
const protectedPattern = /^[A-Za-z0-9+/=]{1,2048}$/;
const scripts = {
  protect:
    "$b=[Console]::In.ReadToEnd();$v=[Text.Encoding]::UTF8.GetBytes($b);" +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($v,$null,'CurrentUser'))",
  unprotect:
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
    "[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))",
} as const;

async function dpapi(mode: keyof typeof scripts, input: string) {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-zA-Z]:\\[^\u0000-\u001f"<>|*?%]+$/.test(root))
    throw new Error("windows_root_unavailable");
  const shell = win32.join(
    root,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const code =
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
    scripts[mode];
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", code],
      {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        signal: AbortSignal.timeout(6000),
      },
    );
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += String(chunk);
      if (text.length > 4096) child.kill();
    });
    child.on("error", () => reject(new Error("runner_credential_unavailable")));
    child.on("close", (status) => {
      if (status !== 0 || text.length > 4096)
        reject(new Error("runner_credential_unavailable"));
      else resolve(text.trim());
    });
    child.stdin.on("error", () =>
      reject(new Error("runner_credential_unavailable")),
    );
    // Never place a runner or device credential in process arguments or output.
    child.stdin.end(input);
  });
}

async function safeDirectory(file: string) {
  const parent = await lstat(dirname(file));
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    (process.platform !== "win32" &&
      ((parent.mode & 0o077) !== 0 || parent.uid !== process.getuid?.()))
  )
    throw new Error("unsafe_runner_credentials_directory");
}

export async function saveRunnerCredential(
  file: string,
  token: string,
  origin: string,
) {
  if (!credentialPattern.test(token))
    throw new Error("invalid_runner_credential");
  const endpoint = new URL(origin);
  if (endpoint.protocol !== "https:" || endpoint.origin !== origin)
    throw new Error("invalid_runner_origin");
  await safeDirectory(file);
  const wrapped =
    process.platform === "win32" ? await dpapi("protect", token) : token;
  const temp = file + "." + randomUUID();
  const fd = await open(temp, "wx", 0o600);
  try {
    await fd.writeFile(
      JSON.stringify({ version: 1, origin, credential: wrapped }),
    );
    await fd.sync();
    await fd.close();
    await rename(temp, file);
  } catch (e) {
    await fd.close().catch(() => undefined);
    await rm(temp, { force: true });
    throw e;
  }
}

export async function loadRunnerCredential(file: string) {
  await safeDirectory(file);
  const info = await lstat(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 4096 ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new Error("unsafe_runner_credential");
  const fd = await open(file, "r");
  try {
    const current = await fd.stat();
    if (
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      current.size !== info.size
    )
      throw new Error("unsafe_runner_credential");
    const value = JSON.parse(await fd.readFile("utf8"));
    if (
      value.version !== 1 ||
      typeof value.origin !== "string" ||
      typeof value.credential !== "string"
    )
      throw new Error("invalid_runner_credential");
    const origin = new URL(value.origin);
    if (origin.protocol !== "https:" || origin.origin !== value.origin)
      throw new Error("invalid_runner_origin");
    const credential =
      process.platform === "win32" && protectedPattern.test(value.credential)
        ? await dpapi("unprotect", value.credential)
        : value.credential;
    if (
      !credentialPattern.test(credential) ||
      (process.platform === "win32" && !protectedPattern.test(value.credential))
    )
      throw new Error("invalid_runner_credential");
    return { origin: value.origin as string, credential };
  } finally {
    await fd.close();
  }
}
