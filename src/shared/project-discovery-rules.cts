import { parseListFilesInput } from "./list-files-rules.cjs";

export const discoveryOperation = "project_discover_files";
export const discoveryPage = 20;
export const discoveryCursor = /^[a-f0-9]{64}:[1-9][0-9]{0,2}$/;
export const discoveryErrors = [
  "invalid_input",
  "invalid_cursor",
  "directory_unavailable",
  "directory_changed",
  "directory_too_large",
] as const;
export type DiscoveryMode = "find" | "search" | "tree";
export type DiscoveryInput = {
  mode: DiscoveryMode;
  path: string;
  depth: number;
  cursor?: string;
  query?: string;
};
export type DiscoveryEntry = {
  path: string;
  kind: "file" | "directory";
  size?: number;
  line?: number;
  excerpt?: string;
};

export function parseDiscoveryInput(raw: unknown): DiscoveryInput | undefined {
  if (!raw || typeof raw !== "object") return;
  const { mode, path, depth, cursor, query } = raw as Record<string, unknown>;
  if (
    (mode !== "find" && mode !== "search" && mode !== "tree") ||
    typeof path !== "string" ||
    !parseListFilesInput({ path }) ||
    typeof depth !== "number" ||
    !Number.isInteger(depth) ||
    depth < 1 ||
    depth > 6 ||
    (cursor !== undefined &&
      (typeof cursor !== "string" || !discoveryCursor.test(cursor)))
  )
    return;
  if (
    mode === "tree"
      ? query !== undefined
      : typeof query !== "string" ||
        !query.trim() ||
        Buffer.byteLength(query) > 160 ||
        /[\p{Cc}\p{Cf}]/u.test(query.replace(/[\u200c\u200d]/g, "")) ||
        (mode === "find" && /[\\/]/.test(query))
  )
    return;
  return {
    mode,
    path,
    depth,
    ...(typeof cursor === "string" ? { cursor } : {}),
    ...(typeof query === "string" ? { query } : {}),
  };
}
