import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectWindowsBuildProject } from "../../out/extension/background-runner-windows-node-profile.cjs";

test("the locally selected directory and exact build/test manifest are pinned", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "hx-direct-build-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  const manifest = join(root, "package.json");
  await writeFile(
    manifest,
    JSON.stringify({
      scripts: { build: "node build.cjs", test: "node --test verify.cjs" },
    }),
  );
  const approval = await inspectWindowsBuildProject(root);
  assert.ok(approval);
  assert.equal(approval.root, root);
  await writeFile(
    manifest,
    JSON.stringify({
      scripts: { build: "node another.cjs", test: "node --test verify.cjs" },
    }),
  );
  const updated = await inspectWindowsBuildProject(root);
  assert.ok(updated);
  assert.equal(updated.inode, approval.inode);
  assert.notEqual(updated.manifestHash, approval.manifestHash);
  await writeFile(
    manifest,
    JSON.stringify({ scripts: { build: "node another.cjs" } }),
  );
  assert.equal(await inspectWindowsBuildProject(root), undefined);
});

test(
  "a package manifest symlink is rejected",
  { skip: process.platform === "win32" },
  async (t) => {
    const parent = await mkdtemp(join(tmpdir(), "hx-direct-link-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, "project");
    await mkdir(root);
    const source = join(parent, "other.json");
    await writeFile(
      source,
      JSON.stringify({
        scripts: { build: "node build.cjs", test: "node test.cjs" },
      }),
    );
    await symlink(source, join(root, "package.json"));
    assert.equal(await inspectWindowsBuildProject(root), undefined);
  },
);
