import { randomUUID } from "node:crypto";
import {
  checkedText,
  type Checkpoint,
  type ProjectState,
  type Task,
  type TaskStatus,
} from "../domain.js";
import type { MutateProject, Mutation } from "./mutations.js";

export type TaskInput = {
  projectId: string;
  taskId?: string | undefined;
  title: string;
  status: TaskStatus;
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
export type ProjectListRow = {
  id: string;
  name: string;
  updatedAt: number;
  archivedAt: number | null;
};
export type TaskRecord = Pick<Task, "status" | "dependencyTaskId"> & {
  archivedAt: number | null;
};
export type ProjectContext = {
  tasks: Task[];
  openTaskCount: number;
  tasksTruncated: boolean;
  checkpoint: Checkpoint | null;
};

export type RecordsRepository = {
  hasProject(owner: string, projectId: string): Promise<boolean>;
  listPage(
    owner: string,
    after: string,
    query: string,
    state: ProjectState,
    limit: number,
    deviceBindingId?: string,
  ): Promise<ProjectListRow[]>;
  context(owner: string, projectId: string): Promise<ProjectContext>;
  rename(owner: string, projectId: string, name: string): Promise<void>;
  readTask(
    owner: string,
    projectId: string,
    taskId: string,
  ): Promise<TaskRecord | undefined>;
  createsCycle(
    owner: string,
    projectId: string,
    dependencyId: string,
    taskId: string,
  ): Promise<boolean>;
  saveTask(owner: string, projectId: string, task: Task): Promise<void>;
  saveCheckpoint(
    owner: string,
    projectId: string,
    checkpoint: Checkpoint,
  ): Promise<void>;
};

export function createProjectRecords(
  repository: RecordsRepository,
  mutate: MutateProject,
) {
  const pageSize = 25;

  return {
    async rename(owner: string, input: RenameProjectInput): Promise<Mutation> {
      const { projectId, name } = input;
      if (!checkedText(name, 240)) return { kind: "invalid_input" };
      return mutate(
        owner,
        "project_rename",
        input,
        JSON.stringify([projectId, name, input.expectedRevision]),
        async () => {
          await repository.rename(owner, projectId, name);
          return projectId;
        },
      );
    },
    async list(
      owner: string,
      query = "",
      cursor = "",
      state: ProjectState = "active",
      deviceBindingId?: string,
    ) {
      if (
        (query && !checkedText(query, 240)) ||
        (cursor && !(await repository.hasProject(owner, cursor)))
      )
        return { kind: "invalid_input" as const };
      const rows = await repository.listPage(
        owner,
        cursor,
        query,
        state,
        pageSize + 1,
        deviceBindingId,
      );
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
    context: repository.context,
    async upsert(owner: string, input: TaskInput): Promise<Mutation> {
      const {
        projectId,
        taskId,
        title,
        status,
        dependencyTaskId,
        expectedRevision,
      } = input;
      if (
        !checkedText(title, 240) ||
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
      return mutate(owner, "task", input, payload, async (at) => {
        const previous = taskId
          ? await repository.readTask(owner, projectId, taskId)
          : undefined;
        if (taskId && !previous) return "not_found";
        if (previous?.archivedAt != null) return "conflict";
        const id = taskId ?? randomUUID();
        const dependency =
          dependencyTaskId === undefined
            ? (previous?.dependencyTaskId ?? null)
            : dependencyTaskId;
        if (typeof dependency === "string") {
          const prerequisite = await repository.readTask(
            owner,
            projectId,
            dependency,
          );
          if (
            !prerequisite ||
            (await repository.createsCycle(owner, projectId, dependency, id)) ||
            (status !== "done" &&
              prerequisite.archivedAt != null &&
              prerequisite.status !== "done")
          )
            return "invalid_input";
        }
        await repository.saveTask(owner, projectId, {
          id,
          title,
          status,
          dependencyTaskId: dependency,
          updatedAt: at,
        });
        return id;
      });
    },
    async checkpoint(owner: string, input: CheckpointInput): Promise<Mutation> {
      const {
        projectId,
        expectedRevision,
        summary,
        nextStep,
        decisions = [],
        blockers = [],
      } = input;
      if (
        !checkedText(summary, 3000) ||
        !checkedText(nextStep, 1500) ||
        [decisions, blockers].some(
          (items) =>
            items.length > 10 || items.some((item) => !checkedText(item, 400)),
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
      return mutate(
        owner,
        "checkpoint",
        input,
        payload,
        async (at, revision) => {
          const id = randomUUID();
          await repository.saveCheckpoint(owner, projectId, {
            id,
            revision,
            summary,
            nextStep,
            decisions,
            blockers,
            savedAt: at,
          });
          return id;
        },
      );
    },
  };
}
