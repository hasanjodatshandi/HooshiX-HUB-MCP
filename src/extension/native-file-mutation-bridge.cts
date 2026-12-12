import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { MAX_EDIT_FILE_BYTES } from "../shared/edit-file-rules.cjs";
import { isProtectedDevicePath } from "./device-work-folder.cjs";

type Status = "EDITED" | "DELETED" | "INVALID" | "CHANGED" | "UNAVAILABLE";
type Request = {
  mode: "edit" | "delete";
  root: string;
  input: { path: string; segments: readonly string[] };
  deadline: number;
  canWrite: () => boolean;
  prepare(original: Buffer, target: string): Buffer | undefined;
};

/** Talks only to the packaged helper, with bounded frames over private pipes. */
export async function mutateViaNativeHelper(
  request: Request,
  spawnHelper: typeof spawn = spawn,
): Promise<Status> {
  const { root, input, mode, canWrite, deadline } = request;
  const target = join(root, ...input.segments);
  try {
    if (
      !canWrite() ||
      deadline <= Date.now() ||
      (await realpath(root)) !== root ||
      isProtectedDevicePath(root) ||
      isProtectedDevicePath(target)
    )
      return "UNAVAILABLE";
    const binary = join(
      __dirname,
      "native",
      process.platform === "win32"
        ? "hooshix-native-file-writer.exe"
        : "hooshix-native-file-writer",
    );
    return await new Promise<Status>((resolve) => {
      const stage = ".hooshix-mutation-" + randomBytes(16).toString("hex");
      const child = spawnHelper(
        binary,
        [mode, root, input.path, stage, String(deadline)],
        {
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      const limit = MAX_EDIT_FILE_BYTES + 128;
      let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let expected: number | undefined;
      let ready = false;
      let committed = false;
      let status: Status = "UNAVAILABLE";
      const kill = () => {
        child.stdin.destroy();
        child.kill();
      };
      const timer = setTimeout(kill, Math.max(1, deadline - Date.now()));
      child.stdin.on("error", () => {});
      child.once("error", () => {
        clearTimeout(timer);
        resolve("UNAVAILABLE");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (pending.length + chunk.length > limit) {
          kill();
          return;
        }
        pending = Buffer.concat([pending, chunk]);
        if (!ready) {
          if (expected === undefined) {
            const end = pending.indexOf(10);
            if (end < 0) {
              if (pending.length > 32) kill();
              return;
            }
            const header = pending.subarray(0, end).toString("ascii");
            pending = pending.subarray(end + 1);
            const match = /^READY ([0-9]{1,7})$/.exec(header);
            if (!match) {
              if (header === "INVALID" || header === "CHANGED") status = header;
              ready = true;
              return;
            }
            expected = Number(match[1]);
            if (
              expected > MAX_EDIT_FILE_BYTES ||
              (mode === "delete" && expected !== 0)
            ) {
              kill();
              return;
            }
          }
          if (pending.length < expected) return;
          const original = pending.subarray(0, expected);
          pending = pending.subarray(expected);
          ready = true;
          try {
            const data =
              Date.now() < deadline && canWrite()
                ? request.prepare(original, target)
                : undefined;
            committed =
              !!data &&
              data.length <= MAX_EDIT_FILE_BYTES &&
              canWrite() &&
              Date.now() < deadline;
            child.stdin.end(
              committed
                ? Buffer.concat([
                    Buffer.from("COMMIT " + data!.length + "\n"),
                    data!,
                  ])
                : "ABORT\n",
            );
          } catch {
            child.stdin.end("ABORT\n");
          }
        }
        const end = pending.indexOf(10);
        if (end < 0) {
          if (pending.length > 32) kill();
          return;
        }
        const reply = pending.subarray(0, end).toString("ascii");
        pending = pending.subarray(end + 1);
        if (
          reply === "INVALID" ||
          reply === "CHANGED" ||
          (committed && reply === (mode === "edit" ? "EDITED" : "DELETED"))
        )
          status = reply;
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? status : "UNAVAILABLE");
      });
    });
  } catch {
    return "UNAVAILABLE";
  }
}
