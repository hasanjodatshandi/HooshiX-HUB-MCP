import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import {
  copyExecutionMs,
  parseProjectPathInput,
  projectPathJobName,
  type ProjectPathInput,
  type ProjectPathResult,
} from "../shared/project-path-rules.cjs";

const statuses = new Map<string, ProjectPathResult>([
  ["APPLIED", { applied: true }],
  ["EXISTS", { error: "destination_exists" }],
  ["NOT_EMPTY", { error: "directory_not_empty" }],
  ["UNSUPPORTED", { error: "unsupported_platform" }],
  ["INVALID", { error: "invalid_input" }],
  ["CHANGED", { error: "source_changed" }],
  ["UNAVAILABLE", { error: "path_unavailable" }],
]);
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Run only the packaged helper, then recheck the grant before it mutates paths.
export async function runProjectPathHelper(
  root: string,
  input: ProjectPathInput,
  expiresAt: number,
  canWrite: () => boolean,
  canContinue = canWrite,
): Promise<ProjectPathResult> {
  const unknown = { error: "path_outcome_unknown" } as const;
  const unavailable = { error: "path_unavailable" } as const;
  const denied = { error: "approval_denied" } as const;
  try {
    if (!canWrite() || expiresAt <= Date.now()) return denied;
    if (
      (await realpath(root)) !== root ||
      isProtectedDevicePath(root) ||
      [input.path, input.to].some(
        (path) => path && isProtectedDevicePath(join(root, path)),
      )
    )
      return unavailable;
    const helper = join(
      __dirname,
      "native",
      "hooshix-native-file-writer" +
        (process.platform === "win32" ? ".exe" : ""),
    );
    const stage = ".hooshix-path-" + randomBytes(16).toString("hex");
    const deadline =
      input.kind === "copy_file"
        ? Date.now() + copyExecutionMs
        : Math.min(expiresAt, Date.now() + 10_000);
    return await new Promise<ProjectPathResult>((resolve) => {
      const child = spawn(
        helper,
        [
          "path-op",
          input.kind,
          root,
          input.path,
          input.to ?? "",
          stage,
          String(deadline),
        ],
        {
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      let committed = false,
        ready = false,
        invalid = false;
      let output = "";
      let result: ProjectPathResult | undefined;
      const timer = setTimeout(
        () => child.kill(),
        Math.max(0, deadline - Date.now()),
      );
      const monitor = setInterval(() => {
        try {
          if (committed && !canContinue()) child.kill();
        } catch {
          child.kill();
        }
      }, 500);
      monitor.unref();
      child.stdin.on("error", () => {});
      child.once("error", () => {
        clearTimeout(timer);
        clearInterval(monitor);
        resolve(committed ? unknown : unavailable);
      });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (output.length > 128) {
          invalid = true;
          child.kill();
          return;
        }
        let end: number;
        while ((end = output.indexOf("\n")) >= 0) {
          const line = output.slice(0, end).trimEnd();
          output = output.slice(end + 1);
          if (line === "READY" && !ready && !result) {
            ready = true;
            try {
              committed =
                Date.now() < expiresAt && Date.now() < deadline && canWrite();
            } catch {
              committed = false;
            }
            child.stdin.end(committed ? "COMMIT\n" : "ABORT\n");
          } else if (
            statuses.has(line) &&
            !result &&
            (line !== "APPLIED" || committed)
          ) {
            result = ready && !committed ? denied : statuses.get(line);
          } else {
            invalid = true;
            child.kill();
            return;
          }
        }
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        clearInterval(monitor);
        resolve(
          code === 0 && !invalid && !output && result
            ? result
            : committed
              ? unknown
              : unavailable,
        );
      });
    });
  } catch {
    return unavailable;
  }
}

const finish = (result: ProjectPathResult) => ({ result, delivery() {} });

export const projectPathDeviceJob: DeviceJobHandler = {
  name: projectPathJobName,
  enabled: ({ approveProjectPath }) => !!approveProjectPath,
  async run(job, context) {
    const raw = job.operation.input as Record<string, unknown> | undefined;
    const input = parseProjectPathInput(raw);
    if (
      !raw ||
      !input ||
      typeof raw.projectId !== "string" ||
      !uuid.test(raw.projectId) ||
      typeof raw.folderGrantId !== "string" ||
      !uuid.test(raw.folderGrantId) ||
      typeof raw.expiresAt !== "number" ||
      !Number.isSafeInteger(raw.expiresAt)
    )
      return finish({ error: "invalid_input" });
    if (Date.now() >= raw.expiresAt)
      return finish({ error: "approval_denied" });
    const approved = await context.approveProjectPath?.({
      ...input,
      projectId: raw.projectId,
      folderGrantId: raw.folderGrantId,
      expiresAt: raw.expiresAt,
    });
    if (!approved?.canWrite()) return finish({ error: "approval_denied" });
    const clean = () =>
      ![input.path, input.to].some(
        (path) =>
          path && context.hasUnsavedChanges?.(join(approved.root, path)),
      );
    return finish(
      await runProjectPathHelper(
        approved.root,
        input,
        raw.expiresAt,
        () => approved.canWrite() && clean(),
        () => (approved.canContinue ?? approved.canWrite)() && clean(),
      ),
    );
  },
};
