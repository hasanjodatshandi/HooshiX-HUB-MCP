import type { Checkpoint, ProjectState, TaskStatus } from "../domain.js";
import type { MutateProject } from "./mutations.js";

export type TaskListItem = {
  id: string;
  title: string;
  status: TaskStatus;
  dependencyTaskId: string | null;
  updatedAt: number;
  archivedAt: number | null;
};
type ArchiveInput = {
  projectId: string;
  taskId: string;
  archived: boolean;
  expectedRevision: number;
  requestId: string;
};

export type HistoryRepository = {
  ownsProject(owner: string, projectId: string): Promise<boolean>;
  listTasks(
    owner: string,
    projectId: string,
    after: string,
    status: TaskStatus | null,
    state: ProjectState,
    limit: number,
  ): Promise<TaskListItem[]>;
  listCheckpoints(
    owner: string,
    projectId: string,
    before: number | null,
    limit: number,
  ): Promise<Checkpoint[]>;
  getTask(
    owner: string,
    projectId: string,
    taskId: string,
  ): Promise<
    Pick<TaskListItem, "status" | "dependencyTaskId" | "archivedAt"> | undefined
  >;
  hasActiveDependent(
    owner: string,
    projectId: string,
    taskId: string,
  ): Promise<boolean>;
  archiveTask(
    owner: string,
    projectId: string,
    taskId: string,
    at: number,
  ): Promise<void>;
  restoreTask(owner: string, projectId: string, taskId: string): Promise<void>;
};

export function createProjectHistory(
  repository: HistoryRepository,
  mutate: MutateProject,
) {
  return {
    async listTasks(
      owner: string,
      projectId: string,
      options: {
        status?: TaskStatus | undefined;
        state?: ProjectState | undefined;
        cursor?: string | undefined;
      },
    ) {
      if (!(await repository.ownsProject(owner, projectId)))
        return { kind: "not_found" } as const;
      const rows = await repository.listTasks(
        owner,
        projectId,
        options.cursor ?? "",
        options.status ?? null,
        options.state ?? "active",
        26,
      );
      const items = rows.slice(0, 25);
      return {
        kind: "ok",
        tasks: items,
        nextCursor: rows.length > 25 ? items.at(-1)!.id : null,
      } as const;
    },
    async listCheckpoints(owner: string, projectId: string, cursor?: number) {
      if (!(await repository.ownsProject(owner, projectId)))
        return { kind: "not_found" } as const;
      const rows = await repository.listCheckpoints(
        owner,
        projectId,
        cursor ?? null,
        6,
      );
      const items = rows.slice(0, 5);
      return {
        kind: "ok",
        checkpoints: items,
        nextCursor: rows.length > 5 ? items.at(-1)!.revision : null,
      } as const;
    },
    async setTaskArchive(owner: string, input: ArchiveInput) {
      const { projectId, taskId, archived, expectedRevision } = input;
      return mutate(
        owner,
        "task_archive",
        input,
        JSON.stringify([projectId, taskId, archived, expectedRevision]),
        async (at) => {
          const previous = await repository.getTask(owner, projectId, taskId);
          if (!previous) return "not_found";
          if ((previous.archivedAt !== null) === archived) return "conflict";
          if (archived) {
            if (
              previous.status !== "done" &&
              (await repository.hasActiveDependent(owner, projectId, taskId))
            )
              return "conflict";
            await repository.archiveTask(owner, projectId, taskId, at);
          } else {
            const dep = previous.dependencyTaskId;
            if (previous.status !== "done" && typeof dep === "string") {
              const prerequisite = await repository.getTask(
                owner,
                projectId,
                dep,
              );
              if (
                prerequisite?.archivedAt != null &&
                prerequisite.status !== "done"
              )
                return "conflict";
            }
            await repository.restoreTask(owner, projectId, taskId);
          }
          return taskId;
        },
      );
    },
  };
}
