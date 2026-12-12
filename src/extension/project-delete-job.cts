import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { deleteApprovedFileOnDevice } from "./file-deleter.cjs";
import { parseDeleteFileInput } from "../shared/delete-file-rules.cjs";

export type ProjectDeleteRequest = {
  projectId: string;
  folderGrantId: string;
  expiresAt: number;
  skipLocalConfirmation?: boolean;
  path: string;
};

const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const projectDeleteDeviceJob: DeviceJobHandler = {
  name: "project_delete_file",
  enabled: ({ approveProjectDelete }) => !!approveProjectDelete,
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
      !("path" in data)
    )
      return finish({ error: "invalid_input" });
    const file = parseDeleteFileInput({ path: data.path });
    if (!file) return finish({ error: "invalid_input" });
    const { projectId, folderGrantId, expiresAt } = data;
    if (Date.now() >= expiresAt) return finish({ error: "request_expired" });
    const approval = await context.approveProjectDelete?.({
      projectId,
      folderGrantId,
      expiresAt,
      path: file.path,
      skipLocalConfirmation:
        "skipLocalConfirmation" in data && data.skipLocalConfirmation === true,
    });
    if (!approval || !approval.canWrite())
      return finish({ error: "approval_denied" });
    return finish(
      await deleteApprovedFileOnDevice(
        approval.root,
        { path: file.path },
        approval.canWrite,
        context.hasUnsavedChanges,
        expiresAt,
      ),
    );
  },
};
