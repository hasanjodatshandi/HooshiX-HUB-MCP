import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import module from "../../out/extension/file-reader.cjs";
import handlers from "../../out/extension/device-job-handlers.cjs";

test("file reads accept UTF-8 text without a suffix allowlist and reject executable or binary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-file-format-"));
  try {
    for (const name of [
      "README",
      "config.json",
      "main.ts",
      "server.log",
      "sample.custom",
    ]) {
      await writeFile(join(root, name), "سلام\ntext");
      assert.deepEqual(await module.readApprovedFile(root, name), {
        text: "سلام\ntext",
        nextOffset: null,
      });
    }
    await writeFile(
      join(root, "fixture.exe"),
      "text with an executable suffix",
    );
    await writeFile(join(root, "fixture.dll"), "same");
    await writeFile(join(root, "runner"), "#!/bin/sh\n", { mode: 0o700 });
    await writeFile(
      join(root, "header"),
      Buffer.concat([
        Buffer.from("7f454c46", "hex"),
        Buffer.from("safe fixture"),
      ]),
    );
    await writeFile(
      join(root, "image.data"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    await writeFile(
      join(root, "mixed.txt"),
      Buffer.concat([Buffer.alloc(5000, 0x61), Buffer.from([0])]),
    );
    const blocked = [
      "fixture.exe",
      "fixture.dll",
      "header",
      "image.data",
      "mixed.txt",
    ];
    if (process.platform !== "win32") blocked.push("runner");
    for (const name of blocked)
      await assert.rejects(
        module.readApprovedFile(root, name),
        /File not allowed|UTF-8/i,
      );
    await assert.rejects(
      module.readApprovedFile(root, "header", 4),
      /File not allowed/,
    );
    await assert.rejects(
      module.readApprovedFile(root, "mixed.txt", 5000),
      /File not allowed/,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("device jobs only execute registered operations with local access enabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-job-handler-"));
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const input = { path: "README", offset: 0, chunkBytes: 32_768 };
  const job = { id: "fixture", operation: { name: "read_file", input } };
  try {
    await writeFile(join(root, "README"), "private fixture content");
    assert.equal(
      await handlers.executeDeviceJob(job, { workFolder: undefined, log }),
      undefined,
    );
    assert.equal(
      await handlers.executeDeviceJob(
        { ...job, operation: { name: "unknown_tool", input } },
        { workFolder: root, log },
      ),
      undefined,
    );
    assert.equal(lines.length, 0);
    const execution = await handlers.executeDeviceJob(job, {
      workFolder: root,
      log,
    });
    assert.ok(execution);
    assert.deepEqual(execution.result, {
      text: "private fixture content",
      nextOffset: null,
    });
    execution.delivery("sent");
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => !line.includes("private fixture content")));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
