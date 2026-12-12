import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import module from "../../out/extension/project-line-reader.cjs";
import { readProjectLinesOperation } from "../../src/server/tools/files/project-line-operation.ts";

test("project line ranges preserve UTF-8, CRLF and complete line boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-lines-"));
  try {
    await writeFile(join(root, "fixture.txt"), "یک\r\n\r\nxyz\nend");
    assert.deepEqual(
      await module.readApprovedLines(root, "fixture.txt", 2, 4, 6),
      {
        text: "\r\nxyz\n",
        startLine: 2,
        endLine: 3,
        nextLine: 4,
        truncated: true,
      },
    );
    assert.deepEqual(
      await module.readApprovedLines(root, "fixture.txt", 4, 8, 32),
      {
        text: "end",
        startLine: 4,
        endLine: 4,
        nextLine: null,
        truncated: false,
      },
    );
    assert.deepEqual(
      await module.readApprovedLines(root, "fixture.txt", 5, 6, 32),
      {
        text: "",
        startLine: null,
        endLine: null,
        nextLine: null,
        truncated: false,
      },
    );
    assert.deepEqual(
      await module.readApprovedLines(root, "fixture.txt", 1, 1, 4),
      {
        error: "line_read_limit",
      },
    );
    assert.deepEqual(
      await module.readApprovedLines(root, "fixture.txt", 1, 1, 8),
      {
        text: "یک\r\n",
        startLine: 1,
        endLine: 1,
        nextLine: null,
        truncated: false,
      },
    );
    await assert.rejects(
      module.readApprovedLines(root, "fixture.txt", 2, 1, 32),
    );
    await assert.rejects(
      module.readApprovedLines(root, "secret.txt", 1, 1, 32),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("project line jobs distinguish continuation from legacy byte responses", () => {
  const op = readProjectLinesOperation(
    { projectId: "test-project", folderGrantId: "test-grant" },
    "fixture.txt",
    { startLine: 2, endLine: 4 },
    8,
  );
  assert.equal(op.name, "project_read_file_lines");
  assert.equal(op.parseResult({ text: "a", nextOffset: null }), undefined);
  const output = {
    text: "a\n",
    startLine: 2,
    endLine: 2,
    nextLine: 3,
    truncated: true,
  };
  assert.deepEqual(op.parseResult(output), output);
  assert.equal(op.parseResult({ ...output, nextLine: 4 }), undefined);
});
