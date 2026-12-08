import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { projectRecords } from "./project-records.js";

type Change = {
  projectId: string;
  expectedRevision: number;
  requestId: string;
};
type Memory = {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
};
type Summary = Omit<Memory, "content">;
const limit = 25;
const valid = (value: string, bytes: number) =>
  value.trim().length > 0 &&
  !value.includes("\0") &&
  Buffer.byteLength(value) <= bytes;
const fingerprint = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function installProjectMemories(db: DatabaseSync) {
  // This additive table is safe to leave in place if an older hub binary is restored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_memories (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
      title TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, project_id, id),
      FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id) ON DELETE CASCADE
    ) STRICT;
  `);
}

export function projectMemories(
  db: DatabaseSync,
  mutate: ReturnType<typeof projectRecords>["mutate"],
) {
  const owns = db.prepare("SELECT 1 FROM projects WHERE owner = ? AND id = ?");
  const get =
    db.prepare(`SELECT id, title, content, created_at AS createdAt, updated_at AS updatedAt
    FROM project_memories WHERE owner = ? AND project_id = ? AND id = ?`);
  // Read the note and its optimistic save revision from the same database snapshot.
  const getVersioned = db.prepare(`SELECT m.id, m.title, m.content,
    m.created_at AS createdAt, m.updated_at AS updatedAt, p.revision
    FROM project_memories m JOIN projects p ON p.owner = m.owner AND p.id = m.project_id
    WHERE m.owner = ? AND m.project_id = ? AND m.id = ?`);
  const page =
    db.prepare(`SELECT id, title, created_at AS createdAt, updated_at AS updatedAt
    FROM project_memories WHERE owner = ? AND project_id = ? AND id > ? ORDER BY id LIMIT 26`);
  const add = db.prepare(
    "INSERT INTO project_memories VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const edit =
    db.prepare(`UPDATE project_memories SET title = COALESCE(?, title),
    content = COALESCE(?, content), updated_at = ? WHERE owner = ? AND project_id = ? AND id = ?`);
  const remove = db.prepare(
    "DELETE FROM project_memories WHERE owner = ? AND project_id = ? AND id = ?",
  );

  return {
    get(owner: string, projectId: string, memoryId: string) {
      return get.get(owner, projectId, memoryId) as Memory | undefined;
    },
    getVersioned(owner: string, projectId: string, memoryId: string) {
      return getVersioned.get(owner, projectId, memoryId) as
        | (Memory & { revision: number })
        | undefined;
    },
    list(owner: string, projectId: string, cursor = "") {
      if (!owns.get(owner, projectId)) return { kind: "not_found" } as const;
      const rows = page.all(owner, projectId, cursor) as Summary[];
      const memories = rows.slice(0, limit);
      return {
        kind: "ok",
        memories,
        nextCursor: rows.length > limit ? memories.at(-1)!.id : null,
      } as const;
    },
    create(owner: string, input: Change & { title: string; content: string }) {
      const { projectId, title, content, expectedRevision } = input;
      if (!valid(title, 240) || !valid(content, 16_384))
        return { kind: "invalid_input" } as const;
      // Do not copy note contents into retry receipts: deletion leaves only the operation fingerprint.
      return mutate(
        owner,
        "project_memory_create",
        input,
        fingerprint([projectId, title, content, expectedRevision]),
        (at) => {
          const id = randomUUID();
          add.run(owner, projectId, id, title, content, at, at);
          return id;
        },
      );
    },
    update(
      owner: string,
      input: Change & {
        memoryId: string;
        title?: string | undefined;
        content?: string | undefined;
      },
    ) {
      const { projectId, memoryId, title, content, expectedRevision } = input;
      if (
        (title === undefined && content === undefined) ||
        (title !== undefined && !valid(title, 240)) ||
        (content !== undefined && !valid(content, 16_384))
      )
        return { kind: "invalid_input" } as const;
      return mutate(
        owner,
        "project_memory_update",
        input,
        fingerprint([
          projectId,
          memoryId,
          title ?? null,
          content ?? null,
          expectedRevision,
        ]),
        (at) =>
          edit.run(
            title ?? null,
            content ?? null,
            at,
            owner,
            projectId,
            memoryId,
          ).changes === 1
            ? memoryId
            : "not_found",
      );
    },
    delete(owner: string, input: Change & { memoryId: string }) {
      const { projectId, memoryId, expectedRevision } = input;
      return mutate(
        owner,
        "project_memory_delete",
        input,
        fingerprint([projectId, memoryId, expectedRevision]),
        () =>
          remove.run(owner, projectId, memoryId).changes === 1
            ? memoryId
            : "not_found",
      );
    },
  };
}
