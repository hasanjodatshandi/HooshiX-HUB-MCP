import assert from "node:assert/strict";
import {
  link,
  mkdtemp,
  mkdir,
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
import editor from "../../out/extension/file-editor.cjs";

test(
  "edit inserts into an existing CRLF file, preserving the BOM and permissions",
  { skip: process.platform !== "linux" },
  async () => {
    const d = await realpath(await mkdtemp(join(tmpdir(), "hooshix-edit-")));
    try {
      const file = join(d, "notes.txt");
      await writeFile(file, "\uFEFFfirst\r\nsecond\r\n", { mode: 0o640 });
      const input = {
        path: "notes.txt",
        text: "!",
        position: { at: "position", line: 2, column: 2 },
      };
      assert.deepEqual(
        editor.editApprovedFile(d, input, () => true),
        { edited: true, bytesInserted: 1 },
      );
      assert.equal(await readFile(file, "utf8"), "\uFEFFfirst\r\ns!econd\r\n");
      assert.equal((await stat(file)).mode & 0o777, 0o640);
      assert.deepEqual(
        editor.editApprovedFile(
          d,
          { ...input, path: "missing.txt" },
          () => true,
        ),
        { error: "file_unavailable" },
      );
      await assert.rejects(stat(join(d, "missing.txt")), { code: "ENOENT" });
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  },
);

test(
  "edit rejects links, out-of-range positions, unsaved edits, and revoked access",
  { skip: process.platform !== "linux" },
  async () => {
    const d = await realpath(
      await mkdtemp(join(tmpdir(), "hooshix-edit-denied-")),
    );
    try {
      const file = join(d, "notes.txt");
      await writeFile(file, "original");
      await symlink(file, join(d, "symlink.txt"));
      await mkdir(join(d, "nested"));
      await symlink(join(d, "nested"), join(d, "directory-link"));
      await link(file, join(d, "hardlink.txt"));
      const input = { path: "notes.txt", text: "!", position: { at: "end" } };
      for (const path of [
        "notes.txt",
        "hardlink.txt",
        "symlink.txt",
        "directory-link/notes.txt",
      ])
        assert.deepEqual(
          editor.editApprovedFile(d, { ...input, path }, () => true),
          { error: "file_unavailable" },
        );
      await rm(join(d, "hardlink.txt"));
      assert.deepEqual(
        editor.editApprovedFile(
          d,
          { ...input, path: "../notes.txt" },
          () => true,
        ),
        { error: "invalid_input" },
      );
      assert.deepEqual(
        editor.editApprovedFile(
          d,
          { ...input, position: { at: "position", line: 2, column: 1 } },
          () => true,
        ),
        { error: "invalid_position" },
      );
      assert.deepEqual(
        editor.editApprovedFile(
          d,
          input,
          () => true,
          () => true,
        ),
        { error: "file_has_unsaved_changes" },
      );
      let calls = 0;
      assert.deepEqual(
        editor.editApprovedFile(d, input, () => ++calls < 3),
        { error: "file_unavailable" },
      );
      assert.equal(await readFile(file, "utf8"), "original");
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  },
);
