import type { DatabaseSync } from "node:sqlite";
import type { TaskInput, projectRecords } from "./project-records.js";

export function installProjectTaskArchive(db: DatabaseSync) {
  // Keep the original task and status intact; the archive marker can be removed to restore it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_task_archive (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, archived_at INTEGER NOT NULL,
      PRIMARY KEY (owner, project_id, task_id),
      FOREIGN KEY (owner, project_id, task_id) REFERENCES project_tasks(owner, project_id, id) ON DELETE CASCADE
    ) STRICT;
  `);
}

type TaskListItem = {
  id: string;
  title: string;
  status: TaskInput["status"];
  dependencyTaskId: string | null;
  updatedAt: number;
  archivedAt: number | null;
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
type ArchiveInput = {
  projectId: string;
  taskId: string;
  archived: boolean;
  expectedRevision: number;
  requestId: string;
};

export function projectHistory(
  db: DatabaseSync,
  mutate: ReturnType<typeof projectRecords>["mutate"],
) {
  const owns = db.prepare("SELECT 1 FROM projects WHERE owner = ? AND id = ?");
  const tasks =
    db.prepare(`SELECT t.id, t.title, t.status, t.dependency_id AS dependencyTaskId,
    t.updated_at AS updatedAt, a.archived_at AS archivedAt
    FROM project_tasks t LEFT JOIN project_task_archive a
      ON (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id)
    WHERE t.owner = ? AND t.project_id = ? AND t.id > ?
      AND (? IS NULL OR t.status = ?)
      AND CASE ? WHEN 'active' THEN a.task_id IS NULL WHEN 'archived' THEN a.task_id IS NOT NULL ELSE 1 END
    ORDER BY t.id LIMIT 26`);
  const checkpoints =
    db.prepare(`SELECT id, revision, summary, next_step AS nextStep, decisions, blockers, saved_at AS savedAt
    FROM project_checkpoints WHERE owner = ? AND project_id = ? AND (? IS NULL OR revision < ?)
    ORDER BY revision DESC LIMIT 6`);
  const task =
    db.prepare(`SELECT t.status, t.dependency_id AS dependencyTaskId, a.archived_at AS archivedAt
    FROM project_tasks t LEFT JOIN project_task_archive a
      ON (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id)
    WHERE t.owner = ? AND t.project_id = ? AND t.id = ?`);
  const dependent = db.prepare(`SELECT 1 FROM project_tasks t
    WHERE t.owner = ? AND t.project_id = ? AND t.dependency_id = ? AND t.status <> 'done'
      AND NOT EXISTS (SELECT 1 FROM project_task_archive a
        WHERE (a.owner, a.project_id, a.task_id) = (t.owner, t.project_id, t.id)) LIMIT 1`);
  const archive = db.prepare(
    "INSERT INTO project_task_archive VALUES (?, ?, ?, ?)",
  );
  const restore = db.prepare(
    "DELETE FROM project_task_archive WHERE owner = ? AND project_id = ? AND task_id = ?",
  );

  return {
    listTasks(
      owner: string,
      projectId: string,
      options: {
        status?: TaskInput["status"] | undefined;
        state?: "active" | "archived" | "all" | undefined;
        cursor?: string | undefined;
      },
    ) {
      if (!owns.get(owner, projectId)) return { kind: "not_found" } as const;
      const status = options.status ?? null;
      const rows = tasks.all(
        owner,
        projectId,
        options.cursor ?? "",
        status,
        status,
        options.state ?? "active",
      ) as TaskListItem[];
      const items = rows.slice(0, 25);
      return {
        kind: "ok",
        tasks: items,
        nextCursor: rows.length > 25 ? items.at(-1)!.id : null,
      } as const;
    },
    listCheckpoints(owner: string, projectId: string, cursor?: number) {
      if (!owns.get(owner, projectId)) return { kind: "not_found" } as const;
      const before = cursor ?? null;
      const rows = checkpoints.all(
        owner,
        projectId,
        before,
        before,
      ) as CheckpointRow[];
      const items = rows.slice(0, 5).map((row) => ({
        ...row,
        decisions: JSON.parse(row.decisions) as string[],
        blockers: JSON.parse(row.blockers) as string[],
      }));
      return {
        kind: "ok",
        checkpoints: items,
        nextCursor: rows.length > 5 ? items.at(-1)!.revision : null,
      } as const;
    },
    setTaskArchive(owner: string, input: ArchiveInput) {
      const { projectId, taskId, archived, expectedRevision } = input;
      return mutate(
        owner,
        "task_archive",
        input,
        JSON.stringify([projectId, taskId, archived, expectedRevision]),
        (at) => {
          const previous = task.get(owner, projectId, taskId);
          if (!previous) return "not_found";
          if ((previous.archivedAt !== null) === archived) return "conflict";
          if (archived) {
            if (
              previous.status !== "done" &&
              dependent.get(owner, projectId, taskId)
            )
              return "conflict";
            archive.run(owner, projectId, taskId, at);
          } else {
            const dep = previous.dependencyTaskId;
            if (previous.status !== "done" && typeof dep === "string") {
              const prerequisite = task.get(owner, projectId, dep);
              if (
                prerequisite?.archivedAt != null &&
                prerequisite.status !== "done"
              )
                return "conflict";
            }
            restore.run(owner, projectId, taskId);
          }
          return taskId;
        },
      );
    },
  };
}
