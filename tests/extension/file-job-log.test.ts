import assert from "node:assert/strict";
import test from "node:test";
import logModule from "../../out/extension/file-reader.cjs";

test("file job log reports timing and metadata without raw control characters", () => {
  const job = { id: "fixture", path: "README\n\u202E.md", text: "private file contents" };
  const time = new Date("2026-01-02T03:04:05.000Z");
  const read = logModule.fileJobLog("read", job, 37, 12, time);
  assert.match(read, /^\[2026-01-02T03:04:05\.000Z\] read_file File read/);
  assert.ok(read.includes("bytes=37 | elapsed_ms=12"));
  assert.ok(read.includes("\\n\\u202e"));
  assert.ok(!read.includes("\n"));
  assert.ok(!read.includes(job.text));
  assert.match(logModule.fileJobLog("sent", job), /accepted by the hub for ChatGPT/);
});
