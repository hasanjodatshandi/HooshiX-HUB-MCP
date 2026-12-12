import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openProjectStore } from "../../out/server/project-store.js";

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-project-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "projects.sqlite");
}
const input = { name: "نمونه", goal: "حافظهٔ ماندگار", requestId: "request-1" };

test("a project survives a database close and reopen", async (t) => {
  const path = fixture(t);
  const store = await openProjectStore(path, () => 123);
  const created = await store.create("account-a", input);
  await store.close();
  assert.equal(created.kind, "ok");
  if (created.kind !== "ok") return;
  const reopened = await openProjectStore(path);
  try {
    assert.deepEqual(
      await reopened.get("account-a", created.project.id),
      created.project,
    );
    assert.deepEqual(await reopened.create("account-a", input), created);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    await reopened.close();
  }
});

test("lookups and request IDs are account-scoped", async (t) => {
  const path = fixture(t);
  const a = await openProjectStore(path);
  const b = await openProjectStore(path);
  try {
    const first = await a.create("account-a", input);
    assert.equal(first.kind, "ok");
    if (first.kind !== "ok") return;
    assert.equal(await b.get("account-b", first.project.id), undefined);
    assert.deepEqual(await b.create("account-a", input), first);
    assert.deepEqual(
      await b.create("account-a", { ...input, goal: "different" }),
      { kind: "conflict" },
    );
    const second = await b.create("account-b", input);
    assert.equal(second.kind, "ok");
    if (second.kind === "ok")
      assert.notEqual(second.project.id, first.project.id);
    assert.deepEqual(await a.create("account-a", { ...input, name: " " }), {
      kind: "invalid_input",
    });
  } finally {
    await b.close();
    await a.close();
  }
});

test("rejects foreign databases and nonprivate files", async (t) => {
  const path = fixture(t);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated (id INTEGER)");
  db.close();
  chmodSync(path, 0o600);
  await assert.rejects(() => openProjectStore(path), /Unrecognized/);
  const check = new DatabaseSync(path);
  try {
    assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 0);
  } finally {
    check.close();
  }
  chmodSync(path, 0o644);
  await assert.rejects(() => openProjectStore(path), /private/);
});

test("a separately started Node process reads a saved project", (t) => {
  const path = fixture(t);
  const moduleUrl = new URL(
    "../../out/server/project-store.js",
    import.meta.url,
  ).href;
  const run = (action: string, arg: string) => {
    const script = `
      import { openProjectStore } from ${JSON.stringify(moduleUrl)};
      const [path, action, arg] = process.argv.slice(1);
      const store = await openProjectStore(path);
      try {
        const result = action === "create"
          ? await store.create("account-a", JSON.parse(arg))
          : await store.get("account-a", arg);
        console.log(JSON.stringify(result));
      } finally { await store.close(); }
    `;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, path, action, arg],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(
      result.status,
      0,
      result.stderr || String(result.error ?? result.signal),
    );
    return JSON.parse(result.stdout);
  };
  const created = run("create", JSON.stringify(input));
  assert.equal(created.kind, "ok");
  assert.deepEqual(run("read", created.project.id), created.project);
});

test("project memory pagination returns every note without other projects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-memory-pagination-"));
  const store = await openProjectStore(join(dir, "projects.sqlite"));
  try {
    const a = await store.create("owner", {
      name: "First",
      goal: "Fixture",
      requestId: "first",
    });
    const b = await store.create("owner", {
      name: "Second",
      goal: "Fixture",
      requestId: "second",
    });
    if (a.kind !== "ok" || b.kind !== "ok")
      assert.fail("Could not create fixture");
    for (let i = 0; i < 26; i++) {
      const note = await store.memories.create("owner", {
        projectId: a.project.id,
        title: "Note " + i,
        content: "Fixture",
        requestId: "note-" + i,
        expectedRevision: i + 1,
      });
      assert.equal(note.kind, "ok");
    }
    const first = await store.memories.list("owner", a.project.id);
    if (first.kind !== "ok" || !first.nextCursor)
      assert.fail("First page missing");
    assert.equal(first.memories.length, 25);
    const next = await store.memories.list(
      "owner",
      a.project.id,
      first.nextCursor,
    );
    if (next.kind !== "ok") assert.fail("Second page missing");
    assert.equal(next.memories.length, 1);
    assert.equal(next.nextCursor, null);
    assert.equal(
      new Set([...first.memories, ...next.memories].map((n) => n.id)).size,
      26,
    );
    assert.deepEqual(await store.memories.list("owner", b.project.id), {
      kind: "ok",
      memories: [],
      nextCursor: null,
    });
    assert.deepEqual(await store.memories.list("other", a.project.id), {
      kind: "not_found",
    });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent ORM note writes replay the same receipt and reject a stale revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-memory-race-"));
  const store = await openProjectStore(join(dir, "projects.sqlite"));
  try {
    const project = await store.create("owner", {
      name: "Fixture",
      goal: "Fixture",
      requestId: "create",
    });
    assert.ok(project.kind === "ok");
    const projectId = project.project.id;
    const note = {
      projectId,
      expectedRevision: 1,
      title: "یادداشت",
      content: "متن",
      requestId: "retry",
    };
    const [saved, replayed, stale] = await Promise.all([
      await store.memories.create("owner", note),
      await store.memories.create("owner", note),
      await store.memories.create("owner", { ...note, requestId: "elsewhere" }),
    ]);
    assert.equal(saved.kind, "ok");
    assert.deepEqual(replayed, saved);
    assert.deepEqual(stale, { kind: "conflict" });
    assert.equal((await store.get("owner", projectId))?.revision, 2);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
