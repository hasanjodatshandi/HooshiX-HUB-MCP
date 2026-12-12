import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { MAX_EDIT_FILE_BYTES } from "../shared/edit-file-rules.cjs";
import { decodeText, withApprovedTextFile } from "./file-reader.cjs";
import { applyApprovedPatchOnDevice } from "./file-editor.cjs";
import {
  parseProjectPatches,
  planProjectPatch,
} from "../shared/project-patch-rules.cjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
function binding(data: Record<string, unknown> | null) {
  if (
    !data ||
    typeof data.projectId !== "string" ||
    !uuid.test(data.projectId) ||
    typeof data.folderGrantId !== "string" ||
    !uuid.test(data.folderGrantId)
  )
    return;
  return { projectId: data.projectId, folderGrantId: data.folderGrantId };
}
const finish = (result: Record<string, unknown>) => ({ result, delivery() {} });

export const projectPatchPreviewJob: DeviceJobHandler = {
  name: "project_preview_patch",
  enabled: ({ resolveProjectRead }) => !!resolveProjectRead,
  async run(job, context) {
    const data = job.operation.input as Record<string, unknown> | null;
    const grant = binding(data);
    const patches = parseProjectPatches(data?.patches);
    if (!grant || !patches) return finish({ error: "invalid_input" });
    try {
      const root = await context.resolveProjectRead?.(grant);
      if (!root) return finish({ error: "project_execution_required" });
      const files = [];
      for (const patch of patches) {
        try {
          const result = await withApprovedTextFile(
            root,
            patch.path,
            async (handle, size) => {
              if (size > BigInt(MAX_EDIT_FILE_BYTES))
                return { error: "file_too_large_or_invalid" };
              const bytes = Buffer.alloc(Number(size));
              let offset = 0;
              while (offset < bytes.length) {
                const { bytesRead } = await handle.read(
                  bytes,
                  offset,
                  bytes.length - offset,
                  offset,
                );
                if (!bytesRead) return { error: "file_changed" };
                offset += bytesRead;
              }
              const result = planProjectPatch(decodeText(bytes, false), patch);
              if ("error" in result) return result;
              const { before, after, beforeBytes, afterBytes, line } = result;
              return { before, after, beforeBytes, afterBytes, line };
            },
          );
          files.push({ path: patch.path, ...result });
        } catch {
          files.push({ path: patch.path, error: "file_unavailable" });
        }
      }
      return (await context.resolveProjectRead?.(grant)) === root
        ? finish({ files })
        : finish({ error: "project_execution_required" });
    } catch {
      return finish({ error: "file_unavailable" });
    }
  },
};

export const projectPatchApplyJob: DeviceJobHandler = {
  name: "project_apply_patch",
  enabled: ({ approveProjectWrite }) => !!approveProjectWrite,
  async run(job, context) {
    const data = job.operation.input as Record<string, unknown> | null;
    const grant = binding(data);
    const patches = parseProjectPatches(data?.patches);
    if (
      !grant ||
      !patches ||
      !data ||
      !Array.isArray(data.digests) ||
      data.digests.length !== patches.length ||
      !data.digests.every((x) => typeof x === "string" && digest.test(x)) ||
      typeof data.expiresAt !== "number" ||
      !Number.isSafeInteger(data.expiresAt)
    )
      return finish({ error: "invalid_input" });
    const expiresAt = data.expiresAt;
    const files = [];
    // Each file is independently confirmed and checked against its preview before publication.
    for (const [i, patch] of patches.entries()) {
      if (Date.now() >= expiresAt) {
        files.push({ path: patch.path, error: "approval_denied" });
        continue;
      }
      try {
        const approved = await context.approveProjectWrite?.({
          ...grant,
          path: patch.path,
          text: patch.text,
          patch,
          expiresAt,
          skipLocalConfirmation: false,
        });
        if (!approved || !approved.canWrite()) {
          files.push({ path: patch.path, error: "approval_denied" });
          continue;
        }
        const result = await applyApprovedPatchOnDevice(
          approved.root,
          patch,
          data.digests[i] as string,
          () => Date.now() < expiresAt && approved.canWrite(),
          context.hasUnsavedChanges,
        );
        files.push({
          path: patch.path,
          ...("error" in result ? result : { applied: true }),
        });
      } catch {
        files.push({ path: patch.path, error: "file_unavailable" });
      }
    }
    return finish({ files });
  },
};
