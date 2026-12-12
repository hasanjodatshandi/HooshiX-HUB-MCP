import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import module from "../../out/extension/file-deleter.cjs";

test(
  "delete removes one existing fixture permanently without prompting",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "hooshix-delete-")),
    );
    try {
      await writeFile(join(root, "fixture.txt"), "temporary test content");
      await writeFile(join(root, "neighbor.txt"), "keep this");
      assert.deepEqual(
        module.deleteApprovedFile(root, { path: "fixture.txt" }, () => true),
        { deleted: true },
      );
      await assert.rejects(stat(join(root, "fixture.txt")), { code: "ENOENT" });
      assert.equal(
        await readFile(join(root, "neighbor.txt"), "utf8"),
        "keep this",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "delete refuses directories, links, traversal, dirty files, and expired or revoked requests",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "hooshix-delete-denied-")),
    );
    try {
      const target = join(root, "fixture.txt");
      await writeFile(target, "keep this");
      await mkdir(join(root, "dir"));
      await symlink(target, join(root, "symlink.txt"));
      await link(target, join(root, "hardlink.txt"));
      for (const path of [
        "dir",
        "symlink.txt",
        "hardlink.txt",
        "fixture.txt",
      ]) {
        assert.deepEqual(
          module.deleteApprovedFile(root, { path }, () => true),
          { error: "file_unavailable" },
        );
      }
      await rm(join(root, "hardlink.txt"));
      const input = { path: "fixture.txt" };
      assert.deepEqual(
        module.deleteApprovedFile(root, { path: "../fixture.txt" }, () => true),
        { error: "invalid_input" },
      );
      assert.deepEqual(
        module.deleteApprovedFile(root, input, () => false),
        { error: "file_unavailable" },
      );
      assert.deepEqual(
        module.deleteApprovedFile(
          root,
          input,
          () => true,
          () => true,
        ),
        { error: "file_has_unsaved_changes" },
      );
      assert.deepEqual(
        module.deleteApprovedFile(
          root,
          input,
          () => true,
          () => false,
          Date.now() - 1,
        ),
        { error: "request_expired" },
      );
      assert.equal(await readFile(target, "utf8"), "keep this");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
