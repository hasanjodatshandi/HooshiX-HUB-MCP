import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openProjectStore } from "../../out/server/project-store.js";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";

test("two project bindings isolate folders on one device and survive hub reopen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-workspaces-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, "projects.sqlite");
  const account = "account-a";
  const deviceBindingId = randomUUID();
  const picker = createLocalProjectFolders();
  const firstPath = join(root, "first");
  const secondPath = join(root, "second");
  await Promise.all([mkdir(firstPath), mkdir(secondPath)]);
  await Promise.all([
    writeFile(join(firstPath, "note.txt"), "A"),
    writeFile(join(secondPath, "note.txt"), "B"),
  ]);
  const store = await openProjectStore(dbPath);
  const a = await store.create(account, {
    name: "First",
    goal: "Fixture",
    requestId: "a",
  });
  const b = await store.create(account, {
    name: "Second",
    goal: "Fixture",
    requestId: "b",
  });
  if (a.kind !== "ok" || b.kind !== "ok") {
    await store.close();
    assert.fail("Could not create fixture projects");
  }
  const [first, second] = [a.project.id, b.project.id];
  const [grantA, grantB] = await Promise.all([
    picker.select(account, first, firstPath),
    picker.select(account, second, secondPath),
  ]);
  if (!grantA || !grantB) {
    await store.close();
    assert.fail("Could not grant fixture folders");
  }
  const bindingA = { projectId: first, deviceBindingId, folderGrantId: grantA };
  const bindingB = {
    projectId: second,
    deviceBindingId,
    folderGrantId: grantB,
  };
  try {
    assert.equal(await store.workspaces.bind(account, bindingA), true);
    assert.equal(await store.workspaces.bind(account, bindingB), true);
    assert.equal(await store.workspaces.bind("account-b", bindingA), false);
  } finally {
    await store.close();
  }
  const reopened = await openProjectStore(dbPath);
  try {
    assert.deepEqual(await reopened.workspaces.get(account, first), bindingA);
    assert.deepEqual(await reopened.workspaces.get(account, second), bindingB);
    assert.equal(await reopened.workspaces.get("account-b", first), undefined);
    assert.equal(
      await reopened.workspaces.matches(account, {
        ...bindingA,
        deviceBindingId: randomUUID(),
      }),
      false,
    );
    assert.equal(
      await reopened.workspaces.matches(account, {
        ...bindingA,
        folderGrantId: grantB,
      }),
      false,
    );
    assert.equal(await picker.resolve(account, first, grantB), undefined);
    assert.equal(await picker.resolve(account, second, grantA), undefined);
    const [rootA, rootB] = await Promise.all([
      picker.resolve(account, first, grantA),
      picker.resolve(account, second, grantB),
    ]);
    assert.ok(rootA && rootB);
    assert.deepEqual(
      await Promise.all([
        readFile(join(rootA, "note.txt"), "utf8"),
        readFile(join(rootB, "note.txt"), "utf8"),
      ]),
      ["A", "B"],
    );
    const rotated = await picker.select(account, first, firstPath);
    assert.ok(rotated && rotated !== grantA);
    assert.equal(
      await reopened.workspaces.bind(account, {
        ...bindingA,
        folderGrantId: rotated,
      }),
      true,
    );
    assert.equal(await reopened.workspaces.unbind(account, bindingA), false);
    assert.equal(await picker.resolve(account, first, grantA), undefined);
    await rename(firstPath, join(root, "old-first"));
    await mkdir(firstPath);
    assert.equal(await picker.resolve(account, first, rotated), undefined);
    assert.equal(
      await picker.resolve(account, second, grantB),
      await realpath(secondPath),
    );
    picker.clearAll();
    assert.equal(await picker.resolve(account, second, grantB), undefined);
  } finally {
    await reopened.close();
  }
});

test("only confirmed local selections restore for the same device, project, and folder identity", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "hooshix-local-restore-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "folder");
  const otherRoot = join(parent, "other-folder");
  await Promise.all([mkdir(root), mkdir(otherRoot)]);
  const namespace = "fixture-device";
  const projectId = randomUUID();
  const otherId = randomUUID();
  const original = createLocalProjectFolders();
  const grant = await original.select(namespace, projectId, root, "execute");
  const unconfirmed = await original.select(
    namespace,
    otherId,
    otherRoot,
    "design",
  );
  assert.ok(grant && unconfirmed);
  assert.ok(original.confirm(namespace, projectId, grant));
  const saved = original.snapshot(namespace);
  const reopened = createLocalProjectFolders();
  reopened.restore("different-device", saved);
  assert.equal(
    await reopened.resolve("different-device", projectId, grant),
    undefined,
  );
  reopened.restore(namespace, saved);
  assert.ok(reopened.canExecute(namespace, projectId, grant));
  assert.equal(
    await reopened.resolve(namespace, projectId, grant),
    await realpath(root),
  );
  assert.equal(
    await reopened.resolve(namespace, otherId, unconfirmed),
    undefined,
  );
  assert.equal(
    await reopened.resolve(namespace, projectId, unconfirmed),
    undefined,
  );
  await rename(root, join(parent, "replaced"));
  await mkdir(root);
  assert.equal(await reopened.resolve(namespace, projectId, grant), undefined);
  reopened.restore(namespace, undefined);
  assert.equal(reopened.canExecute(namespace, projectId, grant), false);
  reopened.restore(namespace, "invalid secret");
  assert.equal(await reopened.resolve(namespace, projectId, grant), undefined);
});
