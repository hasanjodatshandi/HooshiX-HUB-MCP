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
const storeUrl = new URL("../../out/server/project-store.js", import.meta.url)
  .href;
const input = {
  name: "نمونه",
  goal: "آزمون بازیابی",
  requestId: "crash-retry",
};

function crashChild(path: string, script: string) {
  const r = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, path],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(r.signal, "SIGKILL", r.stderr || String(r.error ?? r.status));
  assert.equal(r.stdout, "");
}

test("a committed project survives process loss before the caller receives a reply", async (t) => {
  const path = fixture(t);
  crashChild(
    path,
    `
    import { openProjectStore } from ${JSON.stringify(storeUrl)};
    const store = await openProjectStore(process.argv[1]);
    const created = await store.create("account-a", ${JSON.stringify(input)});
    if (created.kind !== "ok") process.exit(17);
    process.kill(process.pid, "SIGKILL");
  `,
  );
  const store = await openProjectStore(path);
  try {
    // Read the original disk row before retrying; recreating a lost row is not a pass.
    const disk = new DatabaseSync(path, { readOnly: true });
    let savedId: string;
    try {
      const row = disk
        .prepare("SELECT id FROM projects WHERE owner = ? AND request_id = ?")
        .get("account-a", input.requestId);
      assert.equal(typeof row?.id, "string");
      savedId = row!.id as string;
    } finally {
      disk.close();
    }
    const retry = await store.create("account-a", input);
    assert.equal(retry.kind, "ok");
    if (retry.kind !== "ok") return;
    assert.equal(retry.project.id, savedId);
    assert.deepEqual(
      await store.get("account-a", retry.project.id),
      retry.project,
    );
    assert.equal(await store.get("account-b", retry.project.id), undefined);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM projects").get()?.n,
        1,
      );
    } finally {
      db.close();
    }
  } finally {
    await store.close();
  }
});

test("an interrupted SQLite transaction leaves no partial project", async (t) => {
  const path = fixture(t);
  await (await openProjectStore(path)).close();
  crashChild(
    path,
    `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE");
    db.prepare("INSERT INTO projects (owner, id, request_id, name, goal, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("account-a", "unfinished", "crash-retry", "uncommitted", "fixture", 1, 123);
    process.kill(process.pid, "SIGKILL");
  `,
  );
  const store = await openProjectStore(path);
  try {
    assert.equal(await store.get("account-a", "unfinished"), undefined);
    assert.equal((await store.create("account-a", input)).kind, "ok");
  } finally {
    await store.close();
  }
});

test("task and its retry receipt persist after a process dies before acknowledging", async (t) => {
  const path = fixture(t);
  const init = await openProjectStore(path);
  const p = await init.create("account-a", input);
  await init.close();
  assert.equal(p.kind, "ok");
  if (p.kind !== "ok") return;
  const task = {
    projectId: p.project.id,
    expectedRevision: 1,
    title: "durable task",
    status: "todo" as const,
    requestId: "task-crash",
  };
  crashChild(
    path,
    `
    import { openProjectStore } from ${JSON.stringify(storeUrl)};
    const store = await openProjectStore(process.argv[1]);
    if ((await store.upsertTask("account-a", ${JSON.stringify(task)})).kind !== "ok") process.exit(17);
    process.kill(process.pid, "SIGKILL");
  `,
  );
  const store = await openProjectStore(path);
  try {
    const saved = (await store.getContext("account-a", p.project.id))!;
    assert.equal(saved.project.revision, 2);
    assert.equal(saved.openTaskCount, 1);
    const retry = await store.upsertTask("account-a", task);
    assert.equal(retry.kind, "ok");
    const [savedTask] = saved.tasks;
    assert.ok(savedTask);
    if (retry.kind === "ok") assert.equal(retry.value.id, savedTask.id);
    assert.equal(
      (await store.getContext("account-a", p.project.id))?.openTaskCount,
      1,
    );
  } finally {
    await store.close();
  }
});

test("phase-one schema migrates without losing old projects", async (t) => {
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
  const store = await openProjectStore(path);
  try {
    assert.equal(
      (await store.getContext("account-a", "legacy"))?.project.goal,
      "Goal",
    );
    assert.equal(
      (await store.getContext("account-a", "legacy"))?.checkpoint,
      null,
    );
  } finally {
    await store.close();
  }
});

for (const version of [2, 3, 4]) {
  test(`schema version ${version} keeps records and workspace grants on open`, async (t) => {
    const path = fixture(t);
    const projectId = "e9eeef45-4396-451f-b131-51a6595dcb99";
    const deviceId = "f9eeef45-4396-451f-b131-51a6595dcb99";
    const grantId = "a9eeef45-4396-451f-b131-51a6595dcb99";
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(`
        CREATE TABLE projects (owner TEXT NOT NULL, id TEXT NOT NULL, request_id TEXT NOT NULL,
          name TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner, id), UNIQUE (owner, request_id)) STRICT;
        CREATE TABLE project_tasks (
          owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('todo','doing','blocked','done')), dependency_id TEXT,
          updated_at INTEGER NOT NULL, PRIMARY KEY (owner, project_id, id),
          FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id)
        ) STRICT;
        CREATE TABLE project_checkpoints (
          owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
          summary TEXT NOT NULL, next_step TEXT NOT NULL, decisions TEXT NOT NULL, blockers TEXT NOT NULL,
          saved_at INTEGER NOT NULL, PRIMARY KEY (owner, project_id, id), UNIQUE (owner, project_id, revision),
          FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id)
        ) STRICT;
        CREATE TABLE project_mutations (
          owner TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL,
          receipt TEXT NOT NULL, PRIMARY KEY (owner, operation, request_id)
        ) STRICT;
        PRAGMA application_id = 1213427794;
        PRAGMA user_version = ${version};
      `);
      legacy
        .prepare(
          "INSERT INTO projects VALUES (?, ?, 'legacy', 'Name', 'Goal', 2, 123, 456)",
        )
        .run("account-a", projectId);
      legacy
        .prepare(
          "INSERT INTO project_tasks VALUES (?, ?, 'task', 'Legacy task', 'todo', NULL, 456)",
        )
        .run("account-a", projectId);
      if (version >= 3) {
        legacy.exec(`
          CREATE TABLE project_workspaces (
            owner TEXT NOT NULL, project_id TEXT NOT NULL, device_binding_id TEXT NOT NULL, folder_grant_id TEXT NOT NULL,
            PRIMARY KEY (owner, project_id), FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id) ON DELETE CASCADE
          ) STRICT;
        `);
        legacy
          .prepare("INSERT INTO project_workspaces VALUES (?, ?, ?, ?)")
          .run("account-a", projectId, deviceId, grantId);
        if (version === 4) {
          legacy.exec(
            "ALTER TABLE project_workspaces ADD COLUMN mode TEXT NOT NULL DEFAULT 'plan' CHECK (mode IN ('plan','design','execute'))",
          );
          legacy.exec("UPDATE project_workspaces SET mode = 'design'");
          legacy.exec(`
            CREATE TABLE project_memories (
              owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
              title TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
              PRIMARY KEY (owner, project_id, id),
              FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id) ON DELETE CASCADE
            ) STRICT;
          `);
          legacy
            .prepare(
              "INSERT INTO project_memories VALUES (?, ?, 'legacy-note', 'یادداشت', 'متن قدیمی', 123, 456)",
            )
            .run("account-a", projectId);
        }
      }
    } finally {
      legacy.close();
    }

    chmodSync(path, 0o600);
    const store = await openProjectStore(path);
    try {
      assert.equal(
        (await store.getContext("account-a", projectId))?.tasks[0]?.title,
        "Legacy task",
      );
      assert.equal(await store.getContext("account-b", projectId), undefined);
      if (version === 2) {
        assert.equal(
          await store.workspaces.get("account-a", projectId),
          undefined,
        );
      } else {
        const binding = {
          projectId,
          deviceBindingId: deviceId,
          folderGrantId: grantId,
        };
        assert.equal(
          await store.workspaces.confirmsBinding(
            "account-a",
            binding,
            version === 3 ? "plan" : "design",
          ),
          true,
        );
      }
      assert.equal(
        (await store.memories.list("account-a", projectId)).kind,
        "ok",
      );
      if (version === 4) {
        assert.deepEqual(
          await store.memories.getVersioned(
            "account-a",
            projectId,
            "legacy-note",
          ),
          {
            id: "legacy-note",
            title: "یادداشت",
            content: "متن قدیمی",
            createdAt: 123,
            updatedAt: 456,
            revision: 2,
          },
        );
      }
    } finally {
      await store.close();
    }
    const migrated = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        migrated.prepare("PRAGMA user_version").get()?.user_version,
        4,
      );
    } finally {
      migrated.close();
    }
  });
}

test("a failed retry receipt rolls back the note and its project revision", async (t) => {
  const path = fixture(t);
  const store = await openProjectStore(path);
  t.after(async () => await store.close());
  const project = await store.create("account-a", input);
  assert.equal(project.kind, "ok");
  assert.ok(project.kind === "ok");
  const { id: projectId } = project.project;
  const note = {
    projectId,
    title: "یادداشت",
    content: "متن",
    expectedRevision: 1,
    requestId: "note-retry",
  };
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TRIGGER reject_note_receipt BEFORE INSERT ON project_mutations
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;
    `);
    await assert.rejects(
      async () => await store.memories.create("account-a", note),
      /fixture receipt failure/,
    );
    assert.equal((await store.get("account-a", projectId))?.revision, 1);
    assert.deepEqual(await store.memories.list("account-a", projectId), {
      kind: "ok",
      memories: [],
      nextCursor: null,
    });
    db.exec("DROP TRIGGER reject_note_receipt");

    const saved = await store.memories.create("account-a", note);
    assert.equal(saved.kind, "ok");
    assert.deepEqual(await store.memories.create("account-a", note), saved);
    assert.equal((await store.get("account-a", projectId))?.revision, 2);
  } finally {
    db.close();
  }
});
