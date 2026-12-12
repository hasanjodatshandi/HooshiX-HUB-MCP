import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import writer from "../../out/extension/file-writer.cjs";

test(
  "write creates one complete UTF-8 file and refuses to replace it",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-write-test-"));
    try {
      await mkdir(join(root, "docs"));
      const text = "متن آزمایشی\n";
      assert.deepEqual(
        await writer.writeApprovedFile(root, { path: "docs/گزارش.md", text }),
        { created: true, bytesWritten: Buffer.byteLength(text) },
      );
      assert.equal(
        (await stat(join(root, "docs/گزارش.md"))).mode & 0o777,
        0o600,
      );
      assert.deepEqual(
        await writer.writeApprovedFile(root, {
          path: "docs/گزارش.md",
          text: "replacement",
        }),
        { error: "file_exists" },
      );
      assert.equal(await readFile(join(root, "docs/گزارش.md"), "utf8"), text);
      assert.deepEqual(await readdir(join(root, "docs")), ["گزارش.md"]);
      const results = await Promise.all(
        ["one", "two"].map((text) =>
          writer.writeApprovedFile(root, { path: "once.md", text }),
        ),
      );
      assert.equal(results.filter((r) => "created" in r).length, 1);
      assert.equal(
        results.filter((r) => "error" in r && r.error === "file_exists").length,
        1,
      );
      assert.ok(
        ["one", "two"].includes(await readFile(join(root, "once.md"), "utf8")),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "write denies disallowed names, symlinks, missing parents, and revoked permission",
  { skip: process.platform !== "linux" },
  async () => {
    const base = await mkdtemp(join(tmpdir(), "hooshix-write-test-"));
    try {
      const root = join(base, "approved");
      const outside = join(base, "outside");
      await mkdir(root);
      await mkdir(outside);
      await writeFile(join(outside, "existing.txt"), "untouched");
      await symlink(outside, join(root, "alias"));
      await symlink(join(outside, "existing.txt"), join(root, "alias.txt"));
      for (const path of [
        "../outside/new.txt",
        "/abs.txt",
        ".env",
        "go.sh",
        "NUL.txt",
        "secret.txt",
        "docs//x.md",
      ])
        assert.deepEqual(
          await writer.writeApprovedFile(root, { path, text: "x" }),
          { error: "invalid_input" },
        );
      assert.deepEqual(
        await writer.writeApprovedFile(root, {
          path: "x.md",
          text: "ژ".repeat(2049),
        }),
        { error: "invalid_input" },
      );
      assert.deepEqual(
        await writer.writeApprovedFile(root, {
          path: "alias/new.txt",
          text: "x",
        }),
        { error: "file_unavailable" },
      );
      assert.deepEqual(
        await writer.writeApprovedFile(root, { path: "alias.txt", text: "x" }),
        { error: "file_exists" },
      );
      assert.deepEqual(
        await writer.writeApprovedFile(root, {
          path: "missing/new.txt",
          text: "x",
        }),
        { error: "file_unavailable" },
      );
      let checked = 0;
      assert.deepEqual(
        await writer.writeApprovedFile(
          root,
          { path: "revoked.txt", text: "x" },
          () => ++checked < 3,
        ),
        { error: "file_unavailable" },
      );
      assert.deepEqual((await readdir(root)).sort(), ["alias", "alias.txt"]);
      assert.deepEqual(await readdir(outside), ["existing.txt"]);
      assert.equal(
        await readFile(join(outside, "existing.txt"), "utf8"),
        "untouched",
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
