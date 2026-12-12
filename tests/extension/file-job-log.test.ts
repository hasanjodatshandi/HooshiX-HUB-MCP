import assert from "node:assert/strict";
import test from "node:test";
import logModule from "../../out/extension/file-reader.cjs";

test("file job log reports timing and metadata without raw control characters", () => {
  const job = {
    id: "fixture",
    path: "README\n\u202E.md",
    text: "private file contents",
  };
  const time = new Date("2026-01-02T03:04:05.000Z");
  const read = logModule.fileJobLog("read", job, 37, 12, time);
  assert.match(read, /^\[2026-01-02T03:04:05\.000Z\] read_file File read/);
  assert.ok(read.includes("bytes=37 | elapsed_ms=12"));
  assert.ok(read.includes("\\n\\u202e"));
  assert.ok(!read.includes("\n"));
  assert.ok(!read.includes(job.text));
  assert.match(
    logModule.fileJobLog("sent", job),
    /accepted by the hub for ChatGPT/,
  );
});

test(
  "write and edit log lifecycle metadata without logging payloads",
  { skip: process.platform !== "linux" },
  async () => {
    const { mkdtemp, writeFile, rm, realpath } = await import(
      "node:fs/promises"
    );
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { default: handlers } = await import(
      "../../out/extension/device-job-handlers.cjs"
    );
    const d = await realpath(
      await mkdtemp(join(tmpdir(), "hooshix-log-test-")),
    );
    const payload = "private content not for this log";
    try {
      await writeFile(join(d, "edit.txt"), "existing");
      for (const [operation, input, tool, delivery, label] of [
        [
          "write_file",
          { path: "direct.txt", text: payload },
          "write_file",
          "sent",
          "Result accepted by the hub",
        ],
        [
          "write_transferred_file",
          { path: "transfer.txt", text: payload, source: "transfer" },
          "write_file_transfer",
          "not_sent",
          "Result not sent",
        ],
        [
          "write_transferred_file",
          { path: "upload.txt", text: payload, source: "upload" },
          "write_uploaded_file",
          "unconfirmed",
          "Hub did not confirm receipt",
        ],
        [
          "edit_file",
          { path: "edit.txt", text: payload, position: { at: "end" } },
          "edit_file",
          "sent",
          "Result accepted by the hub",
        ],
      ] as const) {
        const logs: string[] = [];
        const execution = await handlers.executeDeviceJob(
          { id: "fixture", operation: { name: operation, input } },
          {
            workFolder: d,
            canWrite: () => true,
            log: (line) => logs.push(line),
          },
        );
        assert.ok(execution);
        assert.ok(!("error" in execution.result));
        execution.delivery(delivery);
        assert.equal(logs.length, 3);
        assert.match(logs[0]!, /^\[\d{4}-\d\d-\d\dT.*Z\]/);
        assert.ok(
          logs.every(
            (line) =>
              line.includes(" " + tool + " ") &&
              line.includes(input.path) &&
              !line.includes(payload),
          ),
        );
        assert.match(logs[1]!, /bytes=\d+ \| elapsed_ms=\d+/);
        assert.ok(logs[2]!.includes(label));
      }
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  },
);
