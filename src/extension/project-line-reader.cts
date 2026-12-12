import { decodeText, withApprovedTextFile } from "./file-reader.cjs";

const maxScanBytes = 2 * 1024 * 1024;
const maxReturnedLines = 500;

// The bounded scan shares the protected reader and returns only complete lines.
export async function readApprovedLines(
  root: string,
  path: string,
  startLine: number,
  endLine: number,
  chunkBytes: number,
) {
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    startLine > endLine ||
    endLine > 1_000_000 ||
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < 4 ||
    chunkBytes > 32_768
  )
    throw new Error("Invalid read range");

  return withApprovedTextFile(root, path, async (handle, size) => {
    if (size > BigInt(maxScanBytes))
      return { error: "line_read_limit" } as const;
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
    const text = decodeText(bytes, false);
    let begin = 0;
    for (let line = 1; line < startLine && begin < text.length; line++) {
      const newline = text.indexOf("\n", begin);
      begin = newline < 0 ? text.length : newline + 1;
    }
    if (begin === text.length)
      return {
        text: "",
        startLine: null,
        endLine: null,
        nextLine: null,
        truncated: false,
      };
    const selected: string[] = [];
    let used = 0;
    for (
      let i = startLine;
      i <= endLine && begin < text.length && selected.length < maxReturnedLines;
      i++
    ) {
      const newline = text.indexOf("\n", begin);
      const end = newline < 0 ? text.length : newline + 1;
      const line = text.slice(begin, end);
      const size = Buffer.byteLength(line);
      if (used + size > chunkBytes) break;
      selected.push(line);
      used += size;
      begin = end;
    }
    if (!selected.length) return { error: "line_read_limit" } as const;
    const actualEnd = startLine + selected.length - 1;
    const nextLine =
      actualEnd < endLine && begin < text.length ? actualEnd + 1 : null;
    return {
      text: selected.join(""),
      startLine,
      endLine: actualEnd,
      nextLine,
      truncated: nextLine !== null,
    };
  });
}
