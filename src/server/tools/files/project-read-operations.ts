import type { DeviceOperation } from "../../device-jobs.js";
import { readFileOperation, type FileResult } from "./file-device-operation.js";
import {
  readProjectLinesOperation,
  type ProjectLineResult,
} from "./project-line-operation.js";

import {
  fullProjectReadBudget,
  fullProjectReadOperation,
} from "../../../shared/project-batch-read-rules.cjs";

type MainResult = FileResult | ProjectLineResult;
type ImportResult =
  | Extract<MainResult, { error: string }>
  | (Exclude<MainResult, { error: string }> & {
      imports: Row[];
      importsTruncated: boolean;
    });

type Grant = { projectId: string; folderGrantId: string };
type Row = Record<string, unknown>;
function record(x: unknown): x is Row {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

export function readProjectImportsOperation(
  grant: Grant,
  path: string,
  offset: number,
  chunkBytes: number,
  lines?: { startLine: number; endLine: number },
): DeviceOperation<ImportResult> {
  const base = lines
    ? readProjectLinesOperation(grant, path, lines, chunkBytes)
    : readFileOperation(path, offset, chunkBytes);
  return {
    name: "project_read_file_imports",
    input: { ...grant, path, ...(lines ?? { offset }), chunkBytes },
    parseResult(raw) {
      const result = base.parseResult(raw);
      if (!result || "error" in result) return result;
      if (
        !record(raw) ||
        !Array.isArray(raw.imports) ||
        raw.imports.length > 12 ||
        typeof raw.importsTruncated !== "boolean"
      )
        return undefined;
      const imports = [];
      for (const entry of raw.imports) {
        if (
          !record(entry) ||
          typeof entry.from !== "string" ||
          entry.from.length > 240 ||
          typeof entry.specifier !== "string" ||
          entry.specifier.length > 240 ||
          (entry.depth !== 1 && entry.depth !== 2)
        )
          return undefined;
        const item = {
          from: entry.from,
          specifier: entry.specifier,
          depth: entry.depth,
        };
        if (entry.status === "unsupported" || entry.status === "unavailable") {
          imports.push({ ...item, status: entry.status });
          continue;
        }
        if (
          typeof entry.path !== "string" ||
          !entry.path ||
          entry.path.length > 240
        )
          return undefined;
        if (entry.status === "cycle" || entry.status === "duplicate") {
          imports.push({ ...item, status: entry.status, path: entry.path });
          continue;
        }
        if (entry.status !== "read") return undefined;
        const part = readFileOperation(entry.path, 0, 2048).parseResult(entry);
        if (!part || "error" in part) return undefined;
        imports.push({ ...item, status: "read", path: entry.path, ...part });
      }
      if (imports.filter((x) => x.status === "read").length > 6)
        return undefined;
      return { ...result, imports, importsTruncated: raw.importsTruncated };
    },
  };
}

export function readProjectBatchOperation(
  grant: Grant,
  paths: string[],
  chunkBytes: number,
  readFull = false,
): DeviceOperation {
  return {
    name: readFull ? fullProjectReadOperation : "project_read_files",
    input: { ...grant, paths, chunkBytes },
    parseResult(raw) {
      if (!record(raw)) return undefined;
      if (raw.error === "file_unavailable")
        return { error: "file_unavailable" };
      if (!Array.isArray(raw.files) || raw.files.length !== paths.length)
        return undefined;
      const files = [];
      for (let i = 0; i < paths.length; i++) {
        const path = paths[i],
          row = raw.files[i];
        if (!path || !record(row) || row.path !== path) return undefined;
        if (readFull && row.error === "response_limit") {
          files.push({ path, error: "response_limit" });
          continue;
        }
        if (
          readFull &&
          typeof row.text === "string" &&
          row.nextOffset === null &&
          row.error === undefined &&
          Buffer.byteLength(row.text) <= fullProjectReadBudget
        ) {
          files.push({ path, text: row.text, nextOffset: null });
          continue;
        }
        const part = readFileOperation(path, 0, chunkBytes).parseResult(row);
        if (readFull && (!part || !("error" in part))) return undefined;
        if (!part) return undefined;
        files.push({ path, ...part });
      }
      if (
        readFull &&
        Buffer.byteLength(JSON.stringify({ files })) > fullProjectReadBudget
      )
        return undefined;
      return { files };
    },
  };
}
