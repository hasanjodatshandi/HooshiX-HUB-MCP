import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type ProjectLifecycleInput = {
  projectId: string;
  expectedRevision: number;
  requestId: string;
};

type ArchiveInput = ProjectLifecycleInput & { archived: boolean };
type DeleteInput = ProjectLifecycleInput & { confirmName: string };
type Receipt = { id: string; revision: number; savedAt: number };
type Result =
  | { kind: "ok"; value: Receipt }
  | {
      kind:
        | "invalid_input"
        | "not_found"
        | "conflict"
        | "archive_required"
        | "name_mismatch";
    };

export function projectLifecycleFingerprint(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function installProjectLifecycle(db: DatabaseSync) {
  // Side tables keep existing project schemas and their migration paths readable.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_archive (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, archived_at INTEGER NOT NULL,
      PRIMARY KEY (owner, project_id),
      FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_delete_receipts (
      owner TEXT NOT NULL, request_hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
      project_id TEXT NOT NULL, revision INTEGER NOT NULL, deleted_at INTEGER NOT NULL,
      PRIMARY KEY (owner, request_hash)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_retired_create_requests (
      owner TEXT NOT NULL, request_hash TEXT NOT NULL,
      PRIMARY KEY (owner, request_hash)
    ) STRICT;
  `);
}

export function projectLifecycle(
  db: DatabaseSync,
  tx: <T>(fn: () => T) => T,
  now: () => number,
) {
  const read =
    db.prepare(`SELECT p.name, p.revision, p.request_id, a.archived_at
    FROM projects p LEFT JOIN project_archive a ON a.owner=p.owner AND a.project_id=p.id
    WHERE p.owner=? AND p.id=?`);
  const archive = db.prepare("INSERT INTO project_archive VALUES (?, ?, ?)");
  const restore = db.prepare(
    "DELETE FROM project_archive WHERE owner=? AND project_id=?",
  );
  const revokeWorkspace = db.prepare(
    "DELETE FROM project_workspaces WHERE owner=? AND project_id=?",
  );
  const bump = db.prepare(
    "UPDATE projects SET revision=?, updated_at=? WHERE owner=? AND id=?",
  );
  const archiveReplay = db.prepare(
    "SELECT payload, receipt FROM project_mutations WHERE owner=? AND operation='project_archive' AND request_id=?",
  );
  const saveArchive = db.prepare(
    "INSERT INTO project_mutations VALUES (?, 'project_archive', ?, ?, ?)",
  );
  const deleteReplay = db.prepare(
    "SELECT fingerprint, project_id, revision, deleted_at FROM project_delete_receipts WHERE owner=? AND request_hash=?",
  );
  const saveDelete = db.prepare(
    "INSERT INTO project_delete_receipts VALUES (?, ?, ?, ?, ?, ?)",
  );
  const retireCreate = db.prepare(
    "INSERT INTO project_retired_create_requests VALUES (?, ?)",
  );
  const purgeReceipts =
    db.prepare(`DELETE FROM project_mutations WHERE owner=? AND (
    (operation='create_identity' AND request_id=?)
    OR CASE operation
      WHEN 'project_rename' THEN json_extract(payload, '$[0]')
      WHEN 'task_archive' THEN json_extract(payload, '$[0]')
      WHEN 'project_archive' THEN json_extract(payload, '$[0]')
      WHEN 'task' THEN json_extract(payload, '$.projectId')
      WHEN 'checkpoint' THEN json_extract(payload, '$.projectId')
    END=?
    OR (operation IN ('project_memory_create','project_memory_update','project_memory_delete')
      AND json_extract(receipt, '$.value.id') IN
        (SELECT id FROM project_memories WHERE owner=? AND project_id=?))
    )`);
  const purgeTasks = db.prepare(
    "DELETE FROM project_tasks WHERE owner=? AND project_id=?",
  );
  const purgeCheckpoints = db.prepare(
    "DELETE FROM project_checkpoints WHERE owner=? AND project_id=?",
  );
  const purgeProject = db.prepare(
    "DELETE FROM projects WHERE owner=? AND id=?",
  );

  function valid(input: ProjectLifecycleInput) {
    return (
      Number.isSafeInteger(input.expectedRevision) &&
      input.expectedRevision >= 1 &&
      input.expectedRevision < Number.MAX_SAFE_INTEGER &&
      !!input.requestId.trim() &&
      !input.requestId.includes("\0") &&
      Buffer.byteLength(input.requestId) <= 128
    );
  }

  return {
    archiveProject(owner: string, input: ArchiveInput): Result {
      if (!valid(input)) return { kind: "invalid_input" };
      return tx(() => {
        const { projectId, requestId, expectedRevision, archived } = input;
        const row = read.get(owner, projectId);
        if (!row) return { kind: "not_found" };
        const payload = JSON.stringify([projectId, expectedRevision, archived]);
        const prior = archiveReplay.get(owner, requestId);
        if (prior)
          return prior.payload === payload
            ? (JSON.parse(prior.receipt as string) as Result)
            : { kind: "conflict" };
        if (
          row.revision !== expectedRevision ||
          (row.archived_at !== null) === archived
        )
          return { kind: "conflict" };
        const savedAt = now();
        if (archived) {
          archive.run(owner, projectId, savedAt);
          // Restoring never reactivates a grant made before archival.
          revokeWorkspace.run(owner, projectId);
        } else restore.run(owner, projectId);
        const revision = expectedRevision + 1;
        bump.run(revision, savedAt, owner, projectId);
        const result = {
          kind: "ok",
          value: { id: projectId, revision, savedAt },
        } as const;
        saveArchive.run(owner, requestId, payload, JSON.stringify(result));
        return result;
      });
    },
    deleteProject(owner: string, input: DeleteInput): Result {
      if (
        !valid(input) ||
        !input.confirmName.trim() ||
        input.confirmName.includes("\0") ||
        Buffer.byteLength(input.confirmName) > 240
      )
        return { kind: "invalid_input" };
      return tx(() => {
        const { projectId, requestId, expectedRevision, confirmName } = input;
        const requestHash = projectLifecycleFingerprint([requestId]);
        const fingerprint = projectLifecycleFingerprint([
          projectId,
          expectedRevision,
          confirmName,
        ]);
        const prior = deleteReplay.get(owner, requestHash);
        if (prior)
          return prior.fingerprint === fingerprint
            ? {
                kind: "ok",
                value: {
                  id: prior.project_id as string,
                  revision: prior.revision as number,
                  savedAt: prior.deleted_at as number,
                },
              }
            : { kind: "conflict" };
        const row = read.get(owner, projectId);
        if (!row) return { kind: "not_found" };
        if (row.revision !== expectedRevision) return { kind: "conflict" };
        if (row.archived_at === null) return { kind: "archive_required" };
        if (row.name !== confirmName) return { kind: "name_mismatch" };
        const savedAt = now();
        const revision = expectedRevision + 1;
        retireCreate.run(owner, projectLifecycleFingerprint([row.request_id]));
        purgeReceipts.run(owner, projectId, projectId, owner, projectId);
        purgeTasks.run(owner, projectId);
        purgeCheckpoints.run(owner, projectId);
        // Current notes, workspace bindings, and the archive marker cascade.
        purgeProject.run(owner, projectId);
        saveDelete.run(
          owner,
          requestHash,
          fingerprint,
          projectId,
          revision,
          savedAt,
        );
        return { kind: "ok", value: { id: projectId, revision, savedAt } };
      });
    },
  };
}
