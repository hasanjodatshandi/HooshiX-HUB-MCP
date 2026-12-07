/**
 * Defines the file-writing rules shared by the Hub and the VS Code extension.
 * Sets the allowed relative paths, UTF-8 text requirements, and byte limits.
 * Only validates input; the file writer checks the actual destination and writes to disk.
 */
export const MAX_WRITE_BYTES = 4096;
export const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
export const LARGE_FILE_IO_TIMEOUT_MS = 180_000;
const reservedName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const protectedName = /secret|password|credential|private|token|key/i;
const executable =
  /\.(?:exe|dll|sys|msi|com|scr|ocx|so(?:\.\d+)*|dylib|elf|wasm|bin|appimage|sh|bash|zsh|fish|bat|cmd|ps1)$/i;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Returns the relative path, path segments, text, and UTF-8 byte count for a valid request.
 * Rejects unsafe paths, sensitive or executable names, and invalid or oversized text.
 * Returns undefined on rejection; the file writer checks the actual destination separately.
 */
export function parseWriteFileInput(raw: unknown, maxBytes = MAX_WRITE_BYTES) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("path" in raw) ||
    !("text" in raw) ||
    typeof raw.path !== "string" ||
    typeof raw.text !== "string"
  )
    return undefined;
  const { path, text } = raw;
  const segments = path.split("/");
  if (
    !path ||
    Buffer.from(path, "utf8").toString("utf8") !== path ||
    Buffer.byteLength(path) > 480 ||
    segments.length > 32 ||
    segments.some(
      (part) =>
        !part ||
        Buffer.byteLength(part) > 240 ||
        part.startsWith(".") ||
        /[. ]$/.test(part) ||
        /[\\:<>"|?*\p{Cc}]/u.test(part) ||
        reservedName.test(part) ||
        protectedName.test(part),
    ) ||
    executable.test(segments.at(-1)!) ||
    /[\uD800-\uDFFF]/u.test(text) ||
    control.test(text) ||
    /^\uFEFF?#!/u.test(text) ||
    Buffer.byteLength(text) > maxBytes
  )
    return undefined;
  return { path, text, segments, bytes: Buffer.byteLength(text) };
}
