import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectOverview } from "./project-overview.js";
import { projectSearch } from "./project-search.js";
import { installProjectMemories, projectMemories } from "./project-memories.js";
import {
  installProjectLifecycle,
  projectLifecycle,
  projectLifecycleFingerprint,
} from "./project-lifecycle.js";
import { migrateProjectRecords, projectRecords } from "./project-records.js";
import {
  installProjectTaskArchive,
  projectHistory,
} from "./project-history.js";
import {
  migrateProjectWorkspaceModes,
  migrateProjectWorkspaces,
  projectWorkspaceBindings,
} from "./project-workspaces.js";

export type Project = {
  id: string;
  name: string;
  goal: string;
  revision: number;
  createdAt: number;
  archivedAt?: number;
};

type ProjectRow = Omit<Project, "archivedAt"> & { archivedAt: number | null };
type CreateInput = { name: string; goal: string; requestId: string };
type CreateResult =
  | { kind: "ok"; project: Project }
  | { kind: "conflict" | "invalid_input" };

function checkedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= maxBytes
  );
}

// Open only the project database in an owner-only directory.
function preparePath(path: string) {
  if (!isAbsolute(path) || basename(path) !== "projects.sqlite")
    throw new Error("Use an absolute projects.sqlite path");
  const uid = process.getuid?.();
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700)
    throw new Error("Project database directory must be private");
  function checkFile(file: string, optional = false) {
    try {
      const row = lstatSync(file);
      if (
        !row.isFile() ||
        row.uid !== uid ||
        row.nlink !== 1 ||
        (row.mode & 0o077) !== 0
      )
        throw new Error("Project database files must be private");
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  checkFile(path, true);
  for (const suffix of ["-journal", "-wal", "-shm"])
    checkFile(path + suffix, true);
  closeSync(
    openSync(
      path,
      constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    ),
  );
  checkFile(path);
}

export function openProjectStore(path: string, now = Date.now) {
  preparePath(path);
  const db = new DatabaseSync(path);
  // Serialize the lookup and insert so retrying the same request cannot create a second project.
  function transaction<T>(
    action: () => T,
    begin: "BEGIN" | "BEGIN IMMEDIATE",
  ): T {
    db.exec(begin);
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const write = <T>(action: () => T): T =>
    transaction(action, "BEGIN IMMEDIATE");
  try {
    // EXTRA syncs the journal directory before a DELETE-mode commit is acknowledged.
    db.exec(
      "PRAGMA busy_timeout = 250; PRAGMA synchronous = EXTRA; PRAGMA foreign_keys = ON",
    );
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 3
    )
      throw new Error("Project database durability settings were not applied");
    write(() => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      const appId = db.prepare("PRAGMA application_id").get()?.application_id;
      if (version === 4 && appId === 1213427794) return;
      if (version === 3 && appId === 1213427794) {
        migrateProjectWorkspaceModes(db);
        return;
      }
      if (version === 2 && appId === 1213427794) {
        migrateProjectWorkspaces(db);
        migrateProjectWorkspaceModes(db);
        return;
      }
      if (version === 1 && appId === 1213427794) {
        migrateProjectRecords(db);
        migrateProjectWorkspaces(db);
        migrateProjectWorkspaceModes(db);
        return;
      }
      if (
        version !== 0 ||
        appId !== 0 ||
        db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get()
      )
        throw new Error("Unrecognized project database schema");
      db.exec(`
        CREATE TABLE projects (
          owner TEXT NOT NULL, id TEXT NOT NULL, request_id TEXT NOT NULL,
          name TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL, PRIMARY KEY (owner, id), UNIQUE (owner, request_id)
        ) STRICT;
        PRAGMA application_id = 1213427794;
        PRAGMA user_version = 1;
      `);
      migrateProjectRecords(db);
      migrateProjectWorkspaces(db);
      migrateProjectWorkspaceModes(db);
    });
    write(() => {
      installProjectMemories(db);
      installProjectTaskArchive(db);
      installProjectLifecycle(db);
    });
    const columns = `id, name, goal, revision, created_at AS createdAt,
      (SELECT archived_at FROM project_archive WHERE owner=projects.owner AND project_id=projects.id) AS archivedAt`;
    const retiredCreate = db.prepare(
      "SELECT 1 FROM project_retired_create_requests WHERE owner=? AND request_hash=?",
    );
    const byRequest = db.prepare(
      `SELECT ${columns}, COALESCE(
        (SELECT payload FROM project_mutations WHERE owner = projects.owner
          AND operation = 'create_identity' AND request_id = projects.id), name
      ) AS creationName FROM projects WHERE owner = ? AND request_id = ?`,
    );
    const byId = db.prepare(
      "SELECT " + columns + " FROM projects WHERE owner = ? AND id = ?",
    );
    const insert = db.prepare(
      "INSERT INTO projects (owner, id, request_id, name, goal, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
    );
    const records = projectRecords(db, write, now);
    const workspaces = projectWorkspaceBindings(db, write);
    const memories = projectMemories(db, records.mutate);
    function project(row: ProjectRow | undefined): Project | undefined {
      return (
        row && {
          id: row.id,
          name: row.name,
          goal: row.goal,
          revision: row.revision,
          createdAt: row.createdAt,
          ...(row.archivedAt !== null ? { archivedAt: row.archivedAt } : {}),
        }
      );
    }
    return {
      create(owner: string, input: CreateInput): CreateResult {
        if (
          !checkedText(owner, 256) ||
          !checkedText(input.name, 240) ||
          !checkedText(input.goal, 4000) ||
          !checkedText(input.requestId, 128)
        )
          return { kind: "invalid_input" };
        const { name, goal, requestId } = input;
        return write(() => {
          if (
            retiredCreate.get(owner, projectLifecycleFingerprint([requestId]))
          )
            return { kind: "conflict" };
          const row = byRequest.get(owner, requestId) as
            | (ProjectRow & { creationName: string })
            | undefined;
          const prior = project(row);
          if (prior)
            return row?.creationName === name && prior.goal === goal
              ? { kind: "ok", project: prior }
              : { kind: "conflict" };
          const created = {
            id: randomUUID(),
            name,
            goal,
            revision: 1,
            createdAt: now(),
          };
          insert.run(
            owner,
            created.id,
            requestId,
            name,
            goal,
            created.createdAt,
            created.createdAt,
          );
          return { kind: "ok", project: created };
        });
      },
      get(owner: string, id: string): Project | undefined {
        if (!checkedText(owner, 256) || !checkedText(id, 64)) return undefined;
        return project(byId.get(owner, id) as ProjectRow | undefined);
      },
      getContext(owner: string, id: string) {
        return transaction(() => {
          const found = project(byId.get(owner, id) as ProjectRow | undefined);
          return found
            ? { project: found, ...records.context(owner, id) }
            : undefined;
        }, "BEGIN");
      },
      workspaces,
      memories,
      listOverview: projectOverview(db),
      search: projectSearch(db),
      list: records.list,
      ...projectHistory(db, records.mutate),
      ...projectLifecycle(db, write, now),
      upsertTask: records.upsert,
      saveCheckpoint: records.checkpoint,
      rename: records.rename,
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
