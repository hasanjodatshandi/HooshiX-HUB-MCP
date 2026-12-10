import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { readApprovedFile } from "./file-reader.cjs";
import { readApprovedLines } from "./project-line-reader.cjs";
import { readProjectImportGraph } from "./project-import-reader.cjs";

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
      const isRange = job.operation.name === "project_read_file_lines" ||
        ("startLine" in data || "endLine" in data);
      const result = isRange
        ? "startLine" in data && typeof data.startLine === "number" &&
          "endLine" in data && typeof data.endLine === "number" && !("offset" in data)
          ? await readApprovedLines(root, data.path, data.startLine, data.endLine, data.chunkBytes)
          : undefined
        : "offset" in data && typeof data.offset === "number" &&
          !("startLine" in data) && !("endLine" in data)
          ? await readApprovedFile(root, data.path, data.offset, data.chunkBytes)
          : undefined;
      if (!result) return deny();
      const enriched = job.operation.name === "project_read_file_imports" && !("error" in result)
        ? { ...result, ...await readProjectImportGraph(root, data.path) }
        : result;
      // Do not return contents if the local selection changed during the read.
      if ((await context.resolveProjectRead?.(grant)) !== root) return deny();
      return finish(enriched);
    } catch {
      return deny();
    }
  },
};

// Older extension builds cannot interpret a line range as a byte offset.
export const projectLineReadDeviceJob: DeviceJobHandler = {
  ...projectReadDeviceJob,
  name: "project_read_file_lines",
};

export const projectImportReadDeviceJob: DeviceJobHandler = {
  ...projectReadDeviceJob,
  name: "project_read_file_imports",
};

// Resolve one Execute grant for the entire batch and discard it if the selection changes.
export const projectBatchReadDeviceJob: DeviceJobHandler = {
  name: "project_read_files",
  enabled: ({ resolveProjectRead }) => !!resolveProjectRead,
  async run(job, context) {
    const finish = (result: Record<string, unknown>) => ({ result, delivery() {} });
    const deny = () => finish({ error: "file_unavailable" });
    const data = job.operation.input as Record<string, unknown> | null;
    if (!data || typeof data !== "object" ||
        typeof data.projectId !== "string" || !id.test(data.projectId) ||
        typeof data.folderGrantId !== "string" || !id.test(data.folderGrantId) ||
        !Array.isArray(data.paths) || !data.paths.length || data.paths.length > 8 ||
        typeof data.chunkBytes !== "number" || !Number.isInteger(data.chunkBytes) ||
        data.chunkBytes < 4 || data.chunkBytes > 4096 ||
        !data.paths.every(p => typeof p === "string" && p.length > 0 && p.length <= 240) ||
        new Set(data.paths).size !== data.paths.length) return deny();
    const grant = { projectId: data.projectId, folderGrantId: data.folderGrantId };
    try {
      const root = await context.resolveProjectRead?.(grant);
      if (!root) return deny();
      const files = [];
      for (const path of data.paths as string[]) {
        try {
          files.push({ path, ...await readApprovedFile(root, path, 0, data.chunkBytes) });
        } catch {
          files.push({ path, error: "file_unavailable" });
        }
      }
      return (await context.resolveProjectRead?.(grant)) === root ? finish({ files }) : deny();
    } catch { return deny(); }
  },
};
