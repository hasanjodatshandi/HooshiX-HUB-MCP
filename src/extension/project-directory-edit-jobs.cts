import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { listApprovedDirectory } from "./directory-lister.cjs";
import { editApprovedFileOnDevice } from "./file-editor.cjs";
import { parseEditFileInput } from "../shared/edit-file-rules.cjs";

const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function grant(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    !("projectId" in input) ||
    typeof input.projectId !== "string" ||
    !id.test(input.projectId) ||
    !("folderGrantId" in input) ||
    typeof input.folderGrantId !== "string" ||
    !id.test(input.folderGrantId)
  )
    return;
  return { projectId: input.projectId, folderGrantId: input.folderGrantId };
}
const finish = (result: Record<string, unknown>) => ({ result, delivery() {} });

export const projectListDeviceJob: DeviceJobHandler = {
  name: "project_list_files",
  enabled: ({ resolveProjectRead }) => !!resolveProjectRead,
  async run(job, { resolveProjectRead }) {
    const input = job.operation.input;
    const binding = grant(input);
    if (!binding) return finish({ error: "invalid_input" });
    const deny = () => finish({ error: "directory_unavailable" });
    try {
      const root = await resolveProjectRead?.(binding);
      if (!root) return deny();
      const result = await listApprovedDirectory(root, input);
      return (await resolveProjectRead?.(binding)) === root
        ? finish(result)
        : deny();
    } catch {
      return deny();
    }
  },
};

export const projectEditDeviceJob: DeviceJobHandler = {
  name: "project_edit_file",
  enabled: ({ approveProjectWrite }) => !!approveProjectWrite,
  async run(job, context) {
    const data = job.operation.input;
    const binding = grant(data);
    const input = parseEditFileInput(data);
    if (
      !binding ||
      !input ||
      !data ||
      typeof data !== "object" ||
      !("expiresAt" in data) ||
      typeof data.expiresAt !== "number" ||
      !Number.isSafeInteger(data.expiresAt)
    )
      return finish({ error: "invalid_input" });
    const { expiresAt } = data;
    const deny = () => finish({ error: "approval_denied" });
    if (Date.now() >= expiresAt) return deny();
    const approved = await context.approveProjectWrite?.({
      ...binding,
      ...input,
      expiresAt,
      skipLocalConfirmation:
        "skipLocalConfirmation" in data && data.skipLocalConfirmation === true,
    });
    if (!approved || !approved.canWrite()) return deny();
    return finish(
      await editApprovedFileOnDevice(
        approved.root,
        input,
        approved.canWrite,
        context.hasUnsavedChanges,
      ),
    );
  },
};
