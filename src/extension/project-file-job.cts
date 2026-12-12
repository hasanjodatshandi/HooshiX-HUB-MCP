import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { writeApprovedFile } from "./file-writer.cjs";
import { parseWriteFileInput } from "../shared/write-file-rules.cjs";

export type ProjectWriteRequest = {
  projectId: string;
  folderGrantId: string;
  expiresAt: number;
  skipLocalConfirmation?: boolean;
  path: string;
  text: string;
  position?: import("../shared/edit-file-position.cjs").InsertionPosition;
  patch?: import("../shared/project-patch-rules.cjs").ProjectPatch;
};
export type ProjectWritePermission = { root: string; canWrite(): boolean };
const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const projectWriteDeviceJob: DeviceJobHandler = {
  name: "project_write_file",
  enabled: ({ approveProjectWrite }) => !!approveProjectWrite,
  async run(job, context) {
    const finish = (result: Record<string, unknown>) => ({
      result,
      delivery() {},
    });
    const data = job.operation.input;
    if (
      !data ||
      typeof data !== "object" ||
      !("projectId" in data) ||
      typeof data.projectId !== "string" ||
      !id.test(data.projectId) ||
      !("folderGrantId" in data) ||
      typeof data.folderGrantId !== "string" ||
      !id.test(data.folderGrantId) ||
      !("expiresAt" in data) ||
      typeof data.expiresAt !== "number" ||
      !Number.isSafeInteger(data.expiresAt) ||
      !("path" in data) ||
      !("text" in data)
    )
      return finish({ error: "invalid_input" });
    const file = parseWriteFileInput({ path: data.path, text: data.text });
    if (!file) return finish({ error: "invalid_input" });
    const { projectId, folderGrantId, expiresAt } = data;
    if (Date.now() >= expiresAt) return finish({ error: "approval_denied" });
    const approved = await context.approveProjectWrite?.({
      projectId,
      folderGrantId,
      expiresAt,
      ...file,
      skipLocalConfirmation:
        "skipLocalConfirmation" in data && data.skipLocalConfirmation === true,
    });
    if (!approved || !approved.canWrite())
      return finish({ error: "approval_denied" });
    // The existing writer rechecks this permission immediately before publishing a new file.
    return finish(
      await writeApprovedFile(approved.root, file, approved.canWrite),
    );
  },
};
