import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type TaskInput = {
  projectId: string;
  taskId?: string | undefined;
  title: string;
  status: "todo" | "doing" | "blocked" | "done";
  dependencyTaskId?: string | null | undefined;
  expectedRevision: number;
  requestId: string;
};
export type CheckpointInput = {
  projectId: string;
  expectedRevision: number;
  requestId: string;
  summary: string;
  nextStep: string;
  decisions?: string[] | undefined;
  blockers?: string[] | undefined;
};
export type RenameProjectInput = {
  projectId: string;
  expectedRevision: number;
  requestId: string;
  name: string;
};
type ErrorKind =
  | "not_found"
  | "conflict"
  | "invalid_input"
  | "project_archived";
type Mutation =
  | { kind: "ok"; value: { id: string; revision: number; savedAt: number } }
  | { kind: ErrorKind };

export function migrateProjectRecords(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE projects ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
    UPDATE projects SET updated_at = created_at;
    CREATE TABLE project_tasks (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
      title TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('todo','doing','blocked','done')),
      dependency_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, project_id, id),
      FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id)
    ) STRICT;
    CREATE INDEX project_tasks_updated ON project_tasks(owner, project_id, updated_at, id);
    CREATE TABLE project_checkpoints (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      summary TEXT NOT NULL, next_step TEXT NOT NULL, decisions TEXT NOT NULL, blockers TEXT NOT NULL,
      saved_at INTEGER NOT NULL, PRIMARY KEY (owner, project_id, id),
      UNIQUE (owner, project_id, revision),
      FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id)
    ) STRICT;
    CREATE TABLE project_mutations (
      owner TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL,
      payload TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY (owner, operation, request_id)
    ) STRICT;
    PRAGMA user_version = 2;
  `);
}

type Task = {
  id: string;
  title: string;
  status: TaskInput["status"];
  dependencyTaskId: string | null;
  updatedAt: number;
};
type CheckpointRow = {
  id: string;
  revision: number;
  summary: string;
  nextStep: string;
  decisions: string;
  blockers: string;
  savedAt: number;
};
type ListItem = {
  id: string;
  name: string;
  updatedAt: number;
  archivedAt: number | null;
};
type ProjectState = "active" | "archived" | "all";
const sizeOk = (value: string, limit: number) =>
  value.trim().length > 0 &&
  !value.includes("\0") &&
  Buffer.byteLength(value) <= limit;

export function projectRecords(
  db: DatabaseSync,
  tx: <T>(fn: () => T) => T,
  now: () => number,
) {
  const pageSize = 25;
  const list =
    db.prepare(`SELECT p.id, p.name, p.updated_at AS updatedAt, a.archived_at AS archivedAt
    FROM projects p LEFT JOIN project_archive a ON a.owner=p.owner AND a.project_id=p.id
    WHERE p.owner = ? AND p.id > ? AND instr(lower(p.name), lower(?)) > 0
      AND (?='all' OR (?='archived') = (a.archived_at IS NOT NULL))
    ORDER BY p.id LIMIT 26`);
  const project = db.prepare(
    `SELECT revision, EXISTS(SELECT 1 FROM project_archive WHERE owner=projects.owner AND project_id=projects.id) AS archived FROM projects WHERE owner = ? AND id = ?`,
  );
  const prior = db.prepare(
    "SELECT payload, receipt FROM project_mutations WHERE owner = ? AND operation = ? AND request_id = ?",
  );
  const save = db.prepare(
    "INSERT INTO project_mutations VALUES (?, ?, ?, ?, ?)",
  );
  // Preserve the original create request without changing the existing database schema.
  const rememberCreationName =
    db.prepare(`INSERT OR IGNORE INTO project_mutations
    (owner, operation, request_id, payload, receipt)
    SELECT owner, 'create_identity', id, name, '{}' FROM projects WHERE owner = ? AND id = ?`);
  const updateName = db.prepare(
    "UPDATE projects SET name = ? WHERE owner = ? AND id = ?",
  );
  const bump = db.prepare(
    "UPDATE projects SET revision = ?, updated_at = ? WHERE owner = ? AND id = ?",
  );
  const task = db.prepare(
    `SELECT t.dependency_id, t.status, a.archived_at FROM project_tasks t
    LEFT JOIN project_task_archive a ON (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id)
    WHERE t.owner = ? AND t.project_id = ? AND t.id = ?`,
  );
  const cycle = db.prepare(`WITH RECURSIVE chain(id) AS (
    SELECT ? UNION SELECT dependency_id FROM project_tasks JOIN chain
    ON project_tasks.id = chain.id WHERE owner = ? AND project_id = ? AND dependency_id IS NOT NULL
  ) SELECT id FROM chain WHERE id = ?`);
  const putTask =
    db.prepare(`INSERT INTO project_tasks VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner, project_id, id) DO UPDATE SET title = excluded.title,
      status = excluded.status, dependency_id = excluded.dependency_id, updated_at = excluded.updated_at`);
  const openCount = db.prepare(
    `SELECT count(*) AS n FROM project_tasks t WHERE t.owner = ? AND t.project_id = ? AND t.status <> 'done'
    AND NOT EXISTS (SELECT 1 FROM project_task_archive a WHERE (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id))`,
  );
  const openTasks =
    db.prepare(`SELECT id, title, status, dependency_id AS dependencyTaskId, updated_at AS updatedAt
    FROM project_tasks t WHERE t.owner = ? AND t.project_id = ? AND t.status <> 'done'
      AND NOT EXISTS (SELECT 1 FROM project_task_archive a WHERE (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id))
    ORDER BY updated_at DESC, id LIMIT 20`);
  const putCheckpoint = db.prepare(
    "INSERT INTO project_checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const last =
    db.prepare(`SELECT id, revision, summary, next_step AS nextStep, decisions, blockers, saved_at AS savedAt
    FROM project_checkpoints WHERE owner = ? AND project_id = ? ORDER BY revision DESC LIMIT 1`);

  // Commit the record, revision and retry receipt together; no success escapes before COMMIT.
  function mutate(
    owner: string,
    operation: string,
    input: { projectId: string; requestId: string; expectedRevision: number },
    payload: string,
    apply: (at: number, revision: number) => string | ErrorKind,
  ): Mutation {
    if (
      !sizeOk(input.requestId, 128) ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1
    )
      return { kind: "invalid_input" };
    return tx(() => {
      const current = project.get(owner, input.projectId);
      if (!current) return { kind: "not_found" };
      const replay = prior.get(owner, operation, input.requestId);
      if (replay)
        return replay.payload === payload
          ? (JSON.parse(replay.receipt as string) as Mutation)
          : { kind: "conflict" };
      if (current.archived) return { kind: "project_archived" };
      if (current.revision !== input.expectedRevision)
        return { kind: "conflict" };
      const revision = input.expectedRevision + 1;
      const at = now();
      const id = apply(at, revision);
      if (
        id === "not_found" ||
        id === "conflict" ||
        id === "invalid_input" ||
        id === "project_archived"
      )
        return { kind: id };
      bump.run(revision, at, owner, input.projectId);
      const result = {
        kind: "ok",
        value: { id, revision, savedAt: at },
      } as const;
      save.run(
        owner,
        operation,
        input.requestId,
        payload,
        JSON.stringify(result),
      );
      return result;
    });
  }

  return {
    mutate,
    rename(owner: string, input: RenameProjectInput): Mutation {
      const { projectId, name } = input;
      if (!sizeOk(name, 240)) return { kind: "invalid_input" };
      return mutate(
        owner,
        "project_rename",
        input,
        JSON.stringify([projectId, name, input.expectedRevision]),
        () => {
          rememberCreationName.run(owner, projectId);
          updateName.run(name, owner, projectId);
          return projectId;
        },
      );
    },
    list(
      owner: string,
      query = "",
      cursor = "",
      state: ProjectState = "active",
    ) {
      if (
        (query && !sizeOk(query, 240)) ||
        (cursor && !project.get(owner, cursor))
      )
        return { kind: "invalid_input" as const };
      const rows = list.all(owner, cursor, query, state, state) as ListItem[];
      const projects = rows
        .slice(0, pageSize)
        .map(({ archivedAt, ...record }) => ({
          ...record,
          ...(archivedAt !== null ? { archivedAt } : {}),
        }));
      return {
        kind: "ok" as const,
        projects,
        nextCursor: rows.length > pageSize ? projects.at(-1)!.id : null,
      };
    },
    context(owner: string, id: string) {
      const row = last.get(owner, id) as CheckpointRow | undefined;
      const tasks = openTasks.all(owner, id) as Task[];
      const count = Number(openCount.get(owner, id)?.n ?? 0);
      return {
        tasks,
        openTaskCount: count,
        tasksTruncated: tasks.length < count,
        checkpoint: row
          ? {
              ...row,
              decisions: JSON.parse(row.decisions),
              blockers: JSON.parse(row.blockers),
            }
          : null,
      };
    },
    upsert(owner: string, input: TaskInput): Mutation {
      const {
        projectId,
        taskId,
        title,
        status,
        dependencyTaskId,
        expectedRevision,
      } = input;
      if (
        !sizeOk(title, 240) ||
        !["todo", "doing", "blocked", "done"].includes(status)
      )
        return { kind: "invalid_input" };
      const payload = JSON.stringify({
        projectId,
        taskId,
        title,
        status,
        dependencyTaskId,
        expectedRevision,
      });
      return mutate(owner, "task", input, payload, (at) => {
        const previous = taskId
          ? task.get(owner, projectId, taskId)
          : undefined;
        if (taskId && !previous) return "not_found";
        if (previous?.archived_at != null) return "conflict";
        const id = taskId ?? randomUUID();
        const dependency =
          dependencyTaskId === undefined
            ? (previous?.dependency_id ?? null)
            : dependencyTaskId;
        if (typeof dependency === "string") {
          const prerequisite = task.get(owner, projectId, dependency);
          if (
            !prerequisite ||
            cycle.get(dependency, owner, projectId, id) ||
            (status !== "done" &&
              prerequisite.archived_at != null &&
              prerequisite.status !== "done")
          )
            return "invalid_input";
        }
        putTask.run(owner, projectId, id, title, status, dependency, at);
        return id;
      });
    },
    checkpoint(owner: string, input: CheckpointInput): Mutation {
      const {
        projectId,
        expectedRevision,
        summary,
        nextStep,
        decisions = [],
        blockers = [],
      } = input;
      if (
        !sizeOk(summary, 3000) ||
        !sizeOk(nextStep, 1500) ||
        [decisions, blockers].some(
          (items) =>
            items.length > 10 || items.some((item) => !sizeOk(item, 400)),
        )
      )
        return { kind: "invalid_input" };
      const payload = JSON.stringify({
        projectId,
        expectedRevision,
        summary,
        nextStep,
        decisions,
        blockers,
      });
      return mutate(owner, "checkpoint", input, payload, (at, revision) => {
        const id = randomUUID();
        putCheckpoint.run(
          owner,
          projectId,
          id,
          revision,
          summary,
          nextStep,
          JSON.stringify(decisions),
          JSON.stringify(blockers),
          at,
        );
        return id;
      });
    },
  };
}
