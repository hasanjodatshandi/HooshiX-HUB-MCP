export type InsertionPosition =
  | { at: "start" | "end" }
  | { at: "position"; line: number; column: number };

export type InsertionResult = { text: string } | { error: "invalid_position" };

function isHighSurrogate(value: number) {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number) {
  return value >= 0xdc00 && value <= 0xdfff;
}

/** Maps a one-based editor position to a UTF-16 offset without clamping it. */
function positionOffset(
  text: string,
  line: number,
  column: number,
): number | undefined {
  if (
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !Number.isSafeInteger(column) ||
    column < 1
  )
    return undefined;

  const breaks = /\r\n|\n|\r/g;
  let start = 0;
  for (let current = 1; current < line; current++) {
    if (!breaks.exec(text)) return undefined;
    start = breaks.lastIndex;
  }

  const end = breaks.exec(text)?.index ?? text.length;
  if (column - 1 > end - start) return undefined;
  const offset = start + column - 1;
  // Never insert between the two UTF-16 units of a supplementary character.
  if (
    isHighSurrogate(text.charCodeAt(offset - 1)) &&
    isLowSurrogate(text.charCodeAt(offset))
  )
    return undefined;
  return offset;
}

/** Inserts the supplied text verbatim. It does not open or modify a file. */
export function insertAtPosition(
  currentText: string,
  insertedText: string,
  position: InsertionPosition,
): InsertionResult {
  const offset =
    position.at === "position"
      ? positionOffset(currentText, position.line, position.column)
      : position.at === "start"
        ? 0
        : currentText.length;
  if (offset === undefined) return { error: "invalid_position" };
  return {
    text:
      currentText.slice(0, offset) + insertedText + currentText.slice(offset),
  };
}
