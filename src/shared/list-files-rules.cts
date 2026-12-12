export const MAX_LIST_PAGE = 100;
export const MAX_DIRECTORY_ENTRIES = 10_000;
export const listFilesErrors = [
  "invalid_input",
  "invalid_cursor",
  "directory_unavailable",
  "directory_changed",
  "directory_too_large",
] as const;
export type ListFilesInput = { path: string; cursor?: string };
export type ListedEntry = {
  name: string;
  kind: "file" | "directory";
  size?: number;
};
export type ListFilesResult =
  | { entries: ListedEntry[]; nextCursor: string | null }
  | { error: (typeof listFilesErrors)[number] };

const reservedName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const sensitiveName = /secret|password|credential|private|token|key/i;
export const listCursorPattern = /^[a-f0-9]{64}:[1-9][0-9]{0,3}$/;

/** Keeps path rules portable and excludes hidden or likely sensitive names. */
export function isListableName(name: string) {
  return (
    !!name &&
    Buffer.byteLength(name) <= 240 &&
    Buffer.from(name).toString() === name &&
    !name.startsWith(".") &&
    !/[. ]$/.test(name) &&
    !/[\\/:<>"|?*\p{Cc}\p{Cf}]/u.test(name) &&
    !reservedName.test(name) &&
    !sensitiveName.test(name)
  );
}

export function parseListFilesInput(raw: unknown) {
  if (!raw || typeof raw !== "object") return undefined;
  const { path, cursor } = raw as Record<string, unknown>;
  if (
    typeof path !== "string" ||
    Buffer.byteLength(path) > 480 ||
    (cursor !== undefined &&
      (typeof cursor !== "string" || !listCursorPattern.test(cursor)))
  )
    return undefined;
  const segments = path === "." ? [] : path.split("/");
  if (segments.length > 32 || !segments.every(isListableName)) return undefined;
  return { path, segments, cursor };
}
