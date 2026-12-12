import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";

test("only the paired device can bind folders to its own projects without sending local paths", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-bind-http-"));
  const projects = await openProjectStore(join(dir, "projects.sqlite"));
  t.after(async () => {
    await projects.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = await projects.create("account-a", {
    name: "First",
    goal: "Fixture",
    requestId: "a",
  });
  const b = await projects.create("account-a", {
    name: "Second",
    goal: "Fixture",
    requestId: "b",
  });
  const other = await projects.create("account-b", {
    name: "Other",
    goal: "Fixture",
    requestId: "other",
  });
  if (a.kind !== "ok" || b.kind !== "ok" || other.kind !== "ok")
    assert.fail("Could not create fixture projects");
  const key = () => randomBytes(32).toString("base64url");
  const hub = createHub(
    { "account-a": key(), "account-b": key() },
    {
      verifyPairToken: async (proof) =>
        proof === "test-pair-a" ? "account-a" : null,
      bindProjectFolder: projects.workspaces.bind,
      confirmProjectFolder: projects.workspaces.confirmsBinding,
      listDeviceProjects: async (owner, cursor) =>
        await projects.list(owner, "", cursor),
      deviceProjectMemories: {
        ...projects.memories,
        get: projects.memories.getVersioned,
      },
    },
  );
  const origin = await hub.listen();
  try {
    const post = (path: string, token: string, body?: object) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(2500),
      });
    const first = { projectId: a.project.id, folderGrantId: randomUUID() };
    const second = { projectId: b.project.id, folderGrantId: randomUUID() };
    const bind = (device: string, body: object) =>
      post("/project-folders/bind", device, body);
    assert.equal((await bind(key(), first)).status, 401);
    const device = key();
    assert.equal(
      (await post("/pair/oauth", "test-pair-a", { deviceKey: device })).status,
      200,
    );
    const createNote = async (
      owner: string,
      projectId: string,
      rev: number,
      title: string,
    ) => {
      const result = await projects.memories.create(owner, {
        projectId,
        expectedRevision: rev,
        title,
        content: "Body: " + title,
        requestId: "note-" + rev,
      });
      if (result.kind !== "ok") assert.fail("Could not create fixture note");
      return result.value.id;
    };
    const note = await createNote("account-a", a.project.id, 1, "First memory");
    const otherNote = await createNote(
      "account-b",
      other.project.id,
      1,
      "Private memory",
    );
    for (let i = 2; i <= 26; i++)
      await createNote("account-a", a.project.id, i, "Note " + i);
    const memories = { action: "list_memories", projectId: a.project.id };
    const getNote = {
      action: "get_memory",
      projectId: a.project.id,
      memoryId: note,
    };
    assert.equal((await bind(key(), memories)).status, 401);
    assert.equal(
      (await bind(device, { ...memories, account: "account-b" })).status,
      400,
    );
    assert.equal(
      (await bind(device, { ...memories, projectId: other.project.id })).status,
      404,
    );
    assert.equal(
      (
        await bind(device, {
          ...getNote,
          projectId: other.project.id,
          memoryId: otherNote,
        })
      ).status,
      404,
    );
    assert.equal(
      (await bind(device, { ...getNote, projectId: b.project.id })).status,
      404,
    );
    const saved = await (await bind(device, getNote)).json();
    assert.equal(saved.memory.content, "Body: First memory");
    const update = {
      action: "update_memory",
      projectId: a.project.id,
      memoryId: note,
      content: "Updated from VS Code\n" + "یادداشت ".repeat(100),
      expectedRevision: saved.memory.revision,
      requestId: randomUUID(),
    };
    assert.equal((await bind(key(), update)).status, 401);
    assert.equal(
      (
        await bind(device, {
          ...update,
          projectId: other.project.id,
          memoryId: otherNote,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await bind(device, {
          ...update,
          projectId: b.project.id,
          expectedRevision: 1,
        })
      ).status,
      404,
    );
    assert.equal(
      (await bind(device, { ...update, title: "Not editable here" })).status,
      400,
    );
    assert.equal((await bind(device, { ...update, content: " " })).status, 400);
    assert.equal(
      (await bind(device, { ...update, content: "x".repeat(16_385) })).status,
      400,
    );
    const response = await bind(device, update);
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.id, note);
    assert.equal(receipt.revision, saved.memory.revision + 1);
    assert.deepEqual(await (await bind(device, update)).json(), receipt);
    assert.equal(
      (
        await bind(device, {
          ...update,
          requestId: randomUUID(),
          content: "Stale edit",
        })
      ).status,
      409,
    );
    const updated = (await (await bind(device, getNote)).json()).memory;
    assert.equal(updated.content, update.content);
    assert.equal(updated.title, saved.memory.title);
    assert.equal(updated.revision, receipt.revision);
    const memoryPage = await (await bind(device, memories)).json();
    assert.equal(memoryPage.memories.length, 25);
    assert.ok(
      memoryPage.memories.every((item: object) => !("content" in item)),
    );
    assert.ok(memoryPage.nextCursor);
    const rest = await (
      await bind(device, { ...memories, cursor: memoryPage.nextCursor })
    ).json();
    assert.equal(rest.memories.length, 1);
    assert.equal(rest.nextCursor, null);
    const empty = await (
      await bind(device, { ...memories, projectId: b.project.id })
    ).json();
    assert.deepEqual(empty, { memories: [], nextCursor: null });
    const owned = new Set([a.project.id, b.project.id]);
    for (let i = 0; i < 24; i++) {
      const fixture = await projects.create("account-a", {
        name: "Fixture " + i,
        goal: "Fixture",
        requestId: "page-" + i,
      });
      if (fixture.kind !== "ok") assert.fail("Could not create page fixture");
      owned.add(fixture.project.id);
    }
    const list = { action: "list" };
    assert.equal((await bind(key(), list)).status, 401);
    assert.equal(
      (await bind(device, { ...list, account: "account-b" })).status,
      400,
    );
    assert.equal(
      (await bind(device, { ...list, cursor: other.project.id })).status,
      400,
    );
    const firstPage = await (await bind(device, list)).json();
    assert.equal(firstPage.projects.length, 25);
    assert.ok(firstPage.nextCursor);
    assert.ok(
      firstPage.projects.every(
        (p: object) => Object.keys(p).sort().join(",") === "id,name",
      ),
    );
    const nextPage = await (
      await bind(device, { ...list, cursor: firstPage.nextCursor })
    ).json();
    assert.equal(nextPage.nextCursor, null);
    assert.equal(nextPage.projects.length, 1);
    assert.deepEqual(
      new Set([...firstPage.projects, ...nextPage.projects].map((p) => p.id)),
      owned,
    );
    assert.equal(
      await projects.workspaces.get("account-a", first.projectId),
      undefined,
    );
    assert.equal(
      (await bind(device, { ...first, absolutePath: "/private/local/path" }))
        .status,
      400,
    );
    assert.equal(
      (await bind(device, { ...first, projectId: other.project.id })).status,
      404,
    );
    assert.deepEqual(
      (await Promise.all([bind(device, first), bind(device, second)])).map(
        (r) => r.status,
      ),
      [200, 200],
    );
    assert.equal(
      (await bind(device, { ...first, action: "verify" })).status,
      200,
    );
    assert.equal(
      (await bind(device, { ...first, action: "verify", mode: "execute" }))
        .status,
      404,
    );
    assert.equal(
      (
        await bind(device, {
          ...first,
          action: "verify",
          folderGrantId: randomUUID(),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await bind(device, {
          ...first,
          action: "verify",
          projectId: other.project.id,
        })
      ).status,
      404,
    );
    const storedA = await projects.workspaces.get("account-a", first.projectId);
    const storedB = await projects.workspaces.get(
      "account-a",
      second.projectId,
    );
    assert.ok(storedA && storedB);
    assert.equal(storedA.deviceBindingId, storedB.deviceBindingId);
    assert.equal(storedA.folderGrantId, first.folderGrantId);
    assert.equal(storedB.folderGrantId, second.folderGrantId);
    assert.equal(
      await projects.workspaces.get("account-b", other.project.id),
      undefined,
    );
    const replacement = key();
    assert.equal(
      (await post("/pair/oauth", "test-pair-a", { deviceKey: replacement }))
        .status,
      200,
    );
    assert.equal((await bind(device, first)).status, 401);
    assert.equal((await bind(device, list)).status, 401);
    assert.equal((await bind(device, getNote)).status, 401);
    assert.equal(
      (await bind(replacement, { ...first, action: "verify" })).status,
      404,
    );
    assert.equal(
      (await bind(device, { ...first, action: "verify" })).status,
      401,
    );
    assert.equal((await bind(replacement, first)).status, 200);
    assert.equal(
      (await bind(replacement, { ...first, action: "verify" })).status,
      200,
    );
    assert.notEqual(
      (await projects.workspaces.get("account-a", first.projectId))
        ?.deviceBindingId,
      storedA.deviceBindingId,
    );
    assert.deepEqual(
      await projects.workspaces.get("account-a", second.projectId),
      storedB,
    );
  } finally {
    await hub.close();
  }
});
