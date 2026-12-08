import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { readApprovedFile } from "./file-reader.cjs";

export type ProjectReadRequest = { projectId: string; folderGrantId: string };
const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const projectReadDeviceJob: DeviceJobHandler = {
  name: "project_read_file",
  enabled: ({ resolveProjectRead }) => !!resolveProjectRead,
  async run(job, context) {
    const finish = (result: Record<string, unknown>) => ({
      result,
      delivery() {},
    });
    const deny = () => finish({ error: "file_unavailable" });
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
      !("path" in data) ||
      typeof data.path !== "string" ||
      !("offset" in data) ||
      typeof data.offset !== "number" ||
      !("chunkBytes" in data) ||
      typeof data.chunkBytes !== "number"
    )
      return deny();
    const grant = {
      projectId: data.projectId,
      folderGrantId: data.folderGrantId,
    };
    try {
      const root = await context.resolveProjectRead?.(grant);
      if (!root) return deny();
      const result = await readApprovedFile(
        root,
        data.path,
        data.offset,
        data.chunkBytes,
      );
      // Do not return contents if the local selection changed during the read.
      if ((await context.resolveProjectRead?.(grant)) !== root) return deny();
      return finish(result);
    } catch {
      return deny();
    }
  },
};
