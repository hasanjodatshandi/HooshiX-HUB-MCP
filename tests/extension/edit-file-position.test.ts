import assert from "node:assert/strict";
import test from "node:test";
import position from "../../out/shared/edit-file-position.cjs";

const { insertAtPosition } = position;

test("insert at the start, at the end, or at a one-based editor position", () => {
  const text = "one\ntwo\nthree";
  assert.deepEqual(insertAtPosition(text, ">", { at: "start" }), {
    text: ">" + text,
  });
  assert.deepEqual(insertAtPosition(text, ">", { at: "end" }), {
    text: text + ">",
  });
  assert.deepEqual(
    insertAtPosition(text, ">", { at: "position", line: 2, column: 2 }),
    { text: "one\nt>wo\nthree" },
  );
  assert.deepEqual(
    insertAtPosition("ab", ">", { at: "position", line: 1, column: 3 }),
    { text: "ab>" },
  );
});

test("insertion preserves line endings and handles a trailing empty line", () => {
  assert.deepEqual(
    insertAtPosition("a\r\nb\r\n", ">", { at: "position", line: 2, column: 1 }),
    { text: "a\r\n>b\r\n" },
  );
  assert.deepEqual(
    insertAtPosition("a\r\n", ">", { at: "position", line: 2, column: 1 }),
    { text: "a\r\n>" },
  );
  assert.deepEqual(
    insertAtPosition("", ">", { at: "position", line: 1, column: 1 }),
    { text: ">" },
  );
});

test("rejects out-of-range positions and never splits an emoji or a CRLF", () => {
  for (const [line, column] of [
    [0, 1],
    [1, 0],
    [1.5, 1],
    [3, 1],
    [1, 4],
    [1, 2],
  ] as const) {
    assert.deepEqual(
      insertAtPosition("😃\r\nx", ">", { at: "position", line, column }),
      { error: "invalid_position" },
    );
  }
  assert.deepEqual(
    insertAtPosition("😃", ">", { at: "position", line: 1, column: 3 }),
    { text: "😃>" },
  );
});
