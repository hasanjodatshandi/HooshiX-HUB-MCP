import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import {
  decodeText,
  readApprovedFile,
  withApprovedTextFile,
} from "./file-reader.cjs";
import { readApprovedLines } from "./project-line-reader.cjs";
import { readProjectImportGraph } from "./project-import-reader.cjs";

import {
  fullProjectReadBudget,
  fullProjectReadOperation,
} from "../shared/project-batch-read-rules.cjs";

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
      const isRange =
        job.operation.name === "project_read_file_lines" ||
        "startLine" in data ||
        "endLine" in data;
      const result = isRange
        ? "startLine" in data &&
          typeof data.startLine === "number" &&
          "endLine" in data &&
          typeof data.endLine === "number" &&
          !("offset" in data)
          ? await readApprovedLines(
              root,
              data.path,
              data.startLine,
              data.endLine,
              data.chunkBytes,
            )
          : undefined
        : "offset" in data &&
            typeof data.offset === "number" &&
            !("startLine" in data) &&
            !("endLine" in data)
          ? await readApprovedFile(
              root,
              data.path,
              data.offset,
              data.chunkBytes,
            )
          : undefined;
      if (!result) return deny();
      const enriched =
        job.operation.name === "project_read_file_imports" &&
        !("error" in result)
          ? { ...result, ...(await readProjectImportGraph(root, data.path)) }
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
    const finish = (result: Record<string, unknown>) => ({
      result,
      delivery() {},
    });
    const deny = () => finish({ error: "file_unavailable" });
    const data = job.operation.input as Record<string, unknown> | null;
    if (
      !data ||
      typeof data !== "object" ||
      typeof data.projectId !== "string" ||
      !id.test(data.projectId) ||
      typeof data.folderGrantId !== "string" ||
      !id.test(data.folderGrantId) ||
      !Array.isArray(data.paths) ||
      !data.paths.length ||
      data.paths.length > 8 ||
      typeof data.chunkBytes !== "number" ||
      !Number.isInteger(data.chunkBytes) ||
      data.chunkBytes < 4 ||
      data.chunkBytes > 4096 ||
      !data.paths.every(
        (p) => typeof p === "string" && p.length > 0 && p.length <= 240,
      ) ||
      new Set(data.paths).size !== data.paths.length
    )
      return deny();
    const full = job.operation.name === fullProjectReadOperation;
    const grant = {
      projectId: data.projectId,
      folderGrantId: data.folderGrantId,
    };
    try {
      const root = await context.resolveProjectRead?.(grant);
      if (!root) return deny();
      const paths = data.paths as string[];
      const files: Record<string, unknown>[] = paths.map((path) => ({
        path,
        error: "response_limit",
      }));
      for (const [index, path] of paths.entries()) {
        try {
          if (!full) {
            files[index] = {
              path,
              ...(await readApprovedFile(root, path, 0, data.chunkBytes)),
            };
            continue;
          }
          // Keep the entire batch bounded, including JSON escaping and error rows.
          const row = await withApprovedTextFile(
            root,
            path,
            async (handle, size) => {
              if (size > BigInt(fullProjectReadBudget)) return undefined;
              const bytes = Buffer.alloc(Number(size));
              let offset = 0;
              while (offset < bytes.length) {
                const { bytesRead } = await handle.read(
                  bytes,
                  offset,
                  bytes.length - offset,
                  offset,
                );
                if (!bytesRead) throw new Error("File changed during read");
                offset += bytesRead;
              }
              if ((await handle.stat({ bigint: true })).size !== size)
                throw new Error("File changed during read");
              return { path, text: decodeText(bytes, false), nextOffset: null };
            },
          );
          if (row) {
            const previous = files[index]!;
            files[index] = row;
            if (
              Buffer.byteLength(JSON.stringify({ files })) >
              fullProjectReadBudget
            )
              files[index] = previous;
          }
        } catch {
          files[index] = { path, error: "file_unavailable" };
        }
      }
      return (await context.resolveProjectRead?.(grant)) === root
        ? finish({ files })
        : deny();
    } catch {
      return deny();
    }
  },
};

// Older extensions never interpret a full batch as a short preview.
export const projectFullBatchReadDeviceJob: DeviceJobHandler = {
  ...projectBatchReadDeviceJob,
  name: fullProjectReadOperation,
};
