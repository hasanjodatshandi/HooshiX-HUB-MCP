import {
  isListableName,
  listCursorPattern,
  listFilesErrors,
  MAX_LIST_PAGE,
  type ListedEntry,
  type ListFilesInput,
  type ListFilesResult,
} from "../../../extension/list-files-rules.cjs";
import type { DeviceOperation } from "../../device-jobs.js";

const errors: ReadonlySet<string> = new Set(listFilesErrors);

export function listFilesOperation(
  input: ListFilesInput,
): DeviceOperation<ListFilesResult> {
  return {
    name: "list_files",
    input: { ...input },
    journalInput: {},
    parseResult(raw) {
      if (!raw || typeof raw !== "object") return undefined;
      if (
        "error" in raw &&
        typeof raw.error === "string" &&
        errors.has(raw.error)
      )
        return { error: raw.error as (typeof listFilesErrors)[number] };
      if (
        !("entries" in raw) ||
        !Array.isArray(raw.entries) ||
        raw.entries.length > MAX_LIST_PAGE ||
        !("nextCursor" in raw) ||
        !(
          raw.nextCursor === null ||
          (typeof raw.nextCursor === "string" &&
            listCursorPattern.test(raw.nextCursor))
        )
      )
        return undefined;
      const entries: ListedEntry[] = [];
      const names = new Set<string>();
      for (const entry of raw.entries) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof entry.name !== "string" ||
          !isListableName(entry.name) ||
          names.has(entry.name) ||
          (entry.kind !== "file" && entry.kind !== "directory")
        )
          return undefined;
        names.add(entry.name);
        entries.push({ name: entry.name, kind: entry.kind });
      }
      return { entries, nextCursor: raw.nextCursor };
    },
  };
}
