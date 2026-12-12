/**
 * Connects the VS Code extension to the packaged native file-writing helper on macOS and Windows.
 * This bridge manages the helper process and its messages; the helper, not this file, writes to disk.
 * Sends the approved folder, destination, and text to the helper. When the helper reports READY,
 * calls canWrite() again and sends COMMIT only if local access is still valid. The helper publishes
 * the complete file under its final name without overwriting an existing file.
 * Linux uses file-writer.cts directly. The native path still needs testing on macOS and Windows.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import {
  LARGE_FILE_IO_TIMEOUT_MS,
  parseWriteFileInput,
} from "../shared/write-file-rules.cjs";

type Input = NonNullable<ReturnType<typeof parseWriteFileInput>>;
type Outcome = "CREATED" | "EXISTS" | "INVALID" | "UNAVAILABLE";

/**
 * Runs only the packaged helper, never a command named by a request.
 * Send file text through stdin, and wait for READY before authorizing publication.
 */
export async function writeViaNativeHelper(
  folder: string,
  input: Input,
  canWrite: () => boolean,
) {
  try {
    if (
      !canWrite() ||
      (await realpath(folder)) !== folder ||
      isProtectedDevicePath(folder) ||
      isProtectedDevicePath(join(folder, ...input.segments))
    )
      return "UNAVAILABLE";
    const binary = join(
      __dirname,
      "native",
      process.platform === "win32"
        ? "hooshix-native-file-writer.exe"
        : "hooshix-native-file-writer",
    );
    return await new Promise<Outcome>((resolve) => {
      const stage = ".hooshix-write-" + randomBytes(16).toString("hex");
      const child = spawn(binary, [folder, input.path, stage], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      let lines = "";
      let ready = false;
      let committed = false;
      let outcome: Outcome = "UNAVAILABLE";
      const deadline = setTimeout(() => child.kill(), LARGE_FILE_IO_TIMEOUT_MS);
      child.stdin.on("error", () => {});
      child.once("error", () => {
        clearTimeout(deadline);
        resolve("UNAVAILABLE");
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        lines += chunk;
        if (lines.length > 128) {
          child.stdin.destroy();
          child.kill();
          return;
        }
        let end: number;
        while ((end = lines.indexOf("\n")) >= 0) {
          const line = lines.slice(0, end).trimEnd();
          lines = lines.slice(end + 1);
          if (line === "READY" && !ready) {
            ready = true;
            committed = canWrite();
            child.stdin.end(committed ? "COMMIT\n" : "ABORT\n");
          } else if (
            (line === "CREATED" && committed) ||
            line === "EXISTS" ||
            line === "INVALID"
          ) {
            outcome = line;
          }
        }
      });
      child.once("close", (code) => {
        clearTimeout(deadline);
        resolve(code === 0 ? outcome : "UNAVAILABLE");
      });
      child.stdin.write(
        Buffer.concat([
          Buffer.from(input.bytes + "\n"),
          Buffer.from(input.text),
        ]),
      );
    });
  } catch {
    return "UNAVAILABLE";
  }
}
