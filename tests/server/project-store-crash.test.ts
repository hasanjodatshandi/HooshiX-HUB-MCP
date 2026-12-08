import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openProjectStore } from "../../out/server/project-store.js";

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-project-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "projects.sqlite");
}
const storeUrl = new URL("../../out/server/project-store.js", import.meta.url).href;
const input = { name: "نمونه", goal: "آزمون بازیابی", requestId: "crash-retry" };

function crashChild(path: string, script: string) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, path],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(r.signal, "SIGKILL", r.stderr || String(r.error ?? r.status));
  assert.equal(r.stdout, "");
}

test("a committed project survives process loss before the caller receives a reply", (t) => {
  const path = fixture(t);
  crashChild(path, `
    import { openProjectStore } from ${JSON.stringify(storeUrl)};
    const store = openProjectStore(process.argv[1]);
    const created = store.create("account-a", ${JSON.stringify(input)});
    if (created.kind !== "ok") process.exit(17);
    process.kill(process.pid, "SIGKILL");
  `);
  const store = openProjectStore(path);
  try {
    // Read the original disk row before retrying; recreating a lost row is not a pass.
    const disk = new DatabaseSync(path, { readOnly: true });
    let savedId: string;
    try {
      const row = disk.prepare("SELECT id FROM projects WHERE owner = ? AND request_id = ?")
        .get("account-a", input.requestId);
      assert.equal(typeof row?.id, "string");
      savedId = row!.id as string;
    } finally { disk.close(); }
    const retry = store.create("account-a", input);
    assert.equal(retry.kind, "ok");
    if (retry.kind !== "ok") return;
    assert.equal(retry.project.id, savedId);
    assert.deepEqual(store.get("account-a", retry.project.id), retry.project);
    assert.equal(store.get("account-b", retry.project.id), undefined);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM projects").get()?.n, 1);
    } finally { db.close(); }
  } finally { store.close(); }
});

test("an interrupted SQLite transaction leaves no partial project", (t) => {
  const path = fixture(t);
  openProjectStore(path).close();
  crashChild(path, `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE");
    db.prepare("INSERT INTO projects (owner, id, request_id, name, goal, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("account-a", "unfinished", "crash-retry", "uncommitted", "fixture", 1, 123);
    process.kill(process.pid, "SIGKILL");
  `);
  const store = openProjectStore(path);
  try {
    assert.equal(store.get("account-a", "unfinished"), undefined);
    assert.equal(store.create("account-a", input).kind, "ok");
  } finally { store.close(); }
});




test("task and its retry receipt persist after a process dies before acknowledging", (t) => {
  const path = fixture(t);
  const init = openProjectStore(path);
  const p = init.create("account-a", input);
  init.close();
  assert.equal(p.kind, "ok");
  if (p.kind !== "ok") return;
  const task = { projectId: p.project.id, expectedRevision: 1, title: "durable task", status: "todo" as const, requestId: "task-crash" };
  crashChild(path, `
    import { openProjectStore } from ${JSON.stringify(storeUrl)};
    const store = openProjectStore(process.argv[1]);
    if (store.upsertTask("account-a", ${JSON.stringify(task)}).kind !== "ok") process.exit(17);
    process.kill(process.pid, "SIGKILL");
  `);
  const store = openProjectStore(path);
  try {
    const saved = store.getContext("account-a", p.project.id)!;
    assert.equal(saved.project.revision, 2);
    assert.equal(saved.openTaskCount, 1);
    const retry = store.upsertTask("account-a", task);
    assert.equal(retry.kind, "ok");
    const [savedTask] = saved.tasks;
    assert.ok(savedTask);
    if (retry.kind === "ok") assert.equal(retry.value.id, savedTask.id);
    assert.equal(store.getContext("account-a", p.project.id)?.openTaskCount, 1);
  } finally { store.close(); }
});

test("phase-one schema migrates without losing old projects", (t) => {
  const path = fixture(t);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE projects (owner TEXT NOT NULL, id TEXT NOT NULL, request_id TEXT NOT NULL,
      name TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (owner, id), UNIQUE (owner, request_id)) STRICT;
    INSERT INTO projects VALUES ('account-a', 'legacy', 'old', 'Name', 'Goal', 1, 123);
    PRAGMA application_id = 1213427794; PRAGMA user_version = 1;
  `);
  db.close();
  chmodSync(path, 0o600);
  const store = openProjectStore(path);
  try {
    assert.equal(store.getContext("account-a", "legacy")?.project.goal, "Goal");
    assert.equal(store.getContext("account-a", "legacy")?.checkpoint, null);
  } finally { store.close(); }
});
