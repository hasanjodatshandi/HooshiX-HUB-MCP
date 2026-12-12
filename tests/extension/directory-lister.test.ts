import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import module from "../../out/extension/directory-lister.cjs";

test("lists the chosen nested directory, not descendants, links or hidden names", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hooshix-list-")));
  try {
    await mkdir(join(root, "docs/sub/deeper"), { recursive: true });
    await writeFile(join(root, "docs/sub/visible.txt"), "not returned");
    await writeFile(join(root, "docs/sub/deeper/other.txt"), "not returned");
    await writeFile(join(root, "docs/sub/.hidden"), "not returned");
    await writeFile(join(root, "docs/sub/password.txt"), "not returned");
    if (process.platform !== "win32")
      await symlink(tmpdir(), join(root, "docs/sub/outside"));
    assert.deepEqual(
      await module.listApprovedDirectory(root, { path: "docs/sub" }),
      {
        entries: [
          { name: "deeper", kind: "directory" },
          { name: "visible.txt", kind: "file" },
        ],
        nextCursor: null,
      },
    );
    assert.deepEqual(await module.listApprovedDirectory(root, { path: "." }), {
      entries: [{ name: "docs", kind: "directory" }],
      nextCursor: null,
    });
    for (const path of ["../", "/etc", "docs/../docs", "docs\\sub"])
      assert.deepEqual(await module.listApprovedDirectory(root, { path }), {
        error: "invalid_input",
      });
    if (process.platform !== "win32")
      assert.deepEqual(
        await module.listApprovedDirectory(root, { path: "docs/sub/outside" }),
        { error: "directory_unavailable" },
      );
    assert.deepEqual(
      await module.listApprovedDirectory(root, { path: "." }, () => false),
      { error: "directory_unavailable" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses a bounded page and rejects a cursor from another directory or an outdated listing", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hooshix-list-page-")),
  );
  try {
    await mkdir(join(root, "other"));
    for (let n = 0; n < 105; n++)
      await writeFile(join(root, "entry" + String(n).padStart(3, "0")), "");
    const first = await module.listApprovedDirectory(root, { path: "." });
    assert.ok(!("error" in first) && first.nextCursor);
    assert.equal(first.entries.length, 100);
    const cursor = first.nextCursor;
    const second = await module.listApprovedDirectory(root, {
      path: ".",
      cursor,
    });
    assert.ok(!("error" in second));
    assert.deepEqual(
      second.entries.map((e) => e.name),
      ["entry100", "entry101", "entry102", "entry103", "entry104", "other"],
    );
    assert.equal(second.nextCursor, null);
    assert.deepEqual(
      await module.listApprovedDirectory(root, { path: "other", cursor }),
      { error: "invalid_cursor" },
    );
    await writeFile(join(root, "new.txt"), "");
    assert.deepEqual(
      await module.listApprovedDirectory(root, { path: ".", cursor }),
      { error: "invalid_cursor" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
