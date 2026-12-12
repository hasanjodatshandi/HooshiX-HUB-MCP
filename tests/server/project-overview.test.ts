import { MikroORM, SqliteDriver } from "@mikro-orm/sql";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { projectOverview } from "../../out/server/project-overview.js";

import { NodeSqliteDialect } from "../../out/server/persistence/sqlite-dialect.js";
import { projectEntities } from "../../out/server/projects/infrastructure/orm/entities.js";

test("project overview matches the latest owned checkpoint and pages only active projects", async () => {
  const db = new DatabaseSync(":memory:");
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName: ":memory:",
    driverOptions: new NodeSqliteDialect(() => db),
    entities: [...projectEntities],
    ensureDatabase: false,
  });
  try {
    db.exec(`
      CREATE TABLE projects (owner TEXT, id TEXT, name TEXT, updated_at INTEGER, PRIMARY KEY (owner, id));
      CREATE TABLE project_archive (owner TEXT, project_id TEXT, PRIMARY KEY (owner, project_id));
      CREATE TABLE project_checkpoints (
        owner TEXT, project_id TEXT, id TEXT, revision INTEGER, summary TEXT, next_step TEXT,
        blockers TEXT, saved_at INTEGER, UNIQUE(owner, project_id, revision)
      );
    `);
    const put = db.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)");
    for (let i = 1; i < 13; i++)
      put.run("alice", String(i).padStart(2, "0"), "project " + i, 99 - i);
    put.run("alice", "13", "archived project", 100);
    put.run("bob", "01", "same ID other account", 500);
    put.run("bob", "14", "other account", 500);
    db.exec(`
      INSERT INTO project_archive VALUES ('alice', '13');
      INSERT INTO project_checkpoints VALUES
        ('alice', '01', 'old', 2, 'old', 'old step', '[]', 48),
        ('alice', '01', 'new', 3, 'latest', 'next action', '["waiting"]', 47),
        ('bob', '01', 'foreign', 4, 'secret', 'secret step', '["secret"]', 49);
    `);
    // Make accidental mutation fail as well as checking the expected results.
    db.exec("PRAGMA query_only = ON");
    const overview = projectOverview(orm.em.fork());
    const first = await overview("alice");
    assert.equal(first.kind, "ok");
    if (first.kind !== "ok") return;
    assert.equal(first.projects.length, 10);
    assert.deepEqual(first.projects[0], {
      id: "01",
      name: "project 1",
      updatedAt: 98,
      checkpoint: {
        id: "new",
        summary: "latest",
        nextStep: "next action",
        blockers: ["waiting"],
        savedAt: 47,
      },
    });
    assert.equal(first.projects[1]?.checkpoint, null);
    assert.equal(first.nextCursor, "10");
    const second = await overview("alice", first.nextCursor ?? undefined);
    assert.equal(second.kind, "ok");
    if (second.kind !== "ok") return;
    assert.deepEqual(
      second.projects.map(({ id }) => id),
      ["11", "12"],
    );
    assert.equal(second.nextCursor, null);
    assert.deepEqual(await overview("alice", "14"), { kind: "invalid_input" });
    assert.deepEqual(await overview("nobody"), {
      kind: "ok",
      projects: [],
      nextCursor: null,
    });
  } finally {
    await orm.close();
  }
});
