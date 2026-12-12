import type { DeviceOperation } from "../../device-jobs.js";

export type ProjectLineResult =
  | {
      text: string;
      startLine: number | null;
      endLine: number | null;
      nextLine: number | null;
      truncated: boolean;
    }
  | { error: "file_unavailable" | "line_read_limit" };

// Use a distinct device operation so older extensions cannot silently return byte chunks.
export function readProjectLinesOperation(
  grant: { projectId: string; folderGrantId: string },
  path: string,
  range: { startLine: number; endLine: number },
  chunkBytes: number,
): DeviceOperation<ProjectLineResult> {
  return {
    name: "project_read_file_lines",
    input: { ...grant, path, ...range, chunkBytes },
    parseResult(raw) {
      if (!raw || typeof raw !== "object") return undefined;
      const r = raw as Record<string, unknown>;
      if (r.error === "file_unavailable" || r.error === "line_read_limit")
        return { error: r.error };
      if (
        typeof r.text !== "string" ||
        Buffer.byteLength(r.text) > chunkBytes ||
        typeof r.truncated !== "boolean"
      )
        return undefined;
      if (
        r.startLine === null &&
        r.endLine === null &&
        r.nextLine === null &&
        !r.truncated &&
        r.text === ""
      ) {
        return {
          text: "",
          startLine: null,
          endLine: null,
          nextLine: null,
          truncated: false,
        };
      }
      if (
        r.startLine !== range.startLine ||
        typeof r.endLine !== "number" ||
        !Number.isSafeInteger(r.endLine) ||
        r.endLine < range.startLine ||
        r.endLine > range.endLine ||
        r.endLine - range.startLine >= 500
      )
        return undefined;
      const lines =
        (r.text.match(/\n/g)?.length ?? 0) + (r.text.endsWith("\n") ? 0 : 1);
      if (!r.text || lines !== r.endLine - range.startLine + 1)
        return undefined;
      if (r.truncated) {
        if (r.nextLine !== r.endLine + 1 || r.nextLine > range.endLine)
          return undefined;
        return {
          text: r.text,
          startLine: range.startLine,
          endLine: r.endLine,
          nextLine: r.nextLine,
          truncated: true,
        };
      }
      if (r.nextLine !== null) return undefined;
      return {
        text: r.text,
        startLine: range.startLine,
        endLine: r.endLine,
        nextLine: null,
        truncated: false,
      };
    },
  };
}
