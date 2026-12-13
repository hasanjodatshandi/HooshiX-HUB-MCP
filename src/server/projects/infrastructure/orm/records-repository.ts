import type { EntityManager } from "@mikro-orm/sql";
import type { ProjectDeviceAssociation } from "../../application/services.js";
import type { HistoryRepository } from "../../application/history.js";
import type { RecordsRepository } from "../../application/records.js";
import type { ProjectState, TaskStatus } from "../../domain.js";
import {
  ProjectCheckpointEntity,
  ProjectEntity,
  ProjectMutationEntity,
  ProjectTaskArchiveEntity,
  ProjectTaskEntity,
} from "./entities.js";
import { projectExists, type Manager } from "./project-repositories.js";

type ProjectTables = {
  projects: {
    owner: string;
    id: string;
    name: string;
    updated_at: number;
    created_on_device: string | null;
  };
  project_workspaces: {
    owner: string;
    project_id: string;
    device_binding_id: string;
  };
  project_archive: { owner: string; project_id: string; archived_at: number };
  project_tasks: {
    owner: string;
    project_id: string;
    id: string;
    title: string;
    status: TaskStatus;
    dependency_id: string | null;
    updated_at: number;
  };
  project_task_archive: {
    owner: string;
    project_id: string;
    task_id: string;
    archived_at: number;
  };
};
const projectKey = (owner: string, id: string) => ({ project: { owner, id } });
const withState = (state: ProjectState) =>
  state === "archived" ? ("is not" as const) : ("is" as const);

function tasks(em: EntityManager, owner: string, projectId: string) {
  return em
    .getKysely<ProjectTables>()
    .selectFrom("project_tasks as task")
    .leftJoin("project_task_archive as archive", (join) =>
      join
        .onRef("archive.owner", "=", "task.owner")
        .onRef("archive.project_id", "=", "task.project_id")
        .onRef("archive.task_id", "=", "task.id"),
    )
    .where("task.owner", "=", owner)
    .where("task.project_id", "=", projectId);
}
const taskFields = [
  "task.id",
  "task.title",
  "task.status",
  "task.dependency_id as dependencyTaskId",
  "task.updated_at as updatedAt",
] as const;

export function checkpoint(row: ProjectCheckpointEntity) {
  const { id, revision, summary, nextStep, decisions, blockers, savedAt } = row;
  return {
    id,
    revision,
    summary,
    nextStep,
    decisions: JSON.parse(decisions) as string[],
    blockers: JSON.parse(blockers) as string[],
    savedAt,
  };
}

export function recordsRepository(manager: Manager): RecordsRepository & {
  deviceAssociations(
    owner: string,
    projectIds: string[],
  ): Promise<ProjectDeviceAssociation[]>;
} {
  return {
    hasProject: (owner, id) => projectExists(manager(), owner, id),
    listPage(owner, after, query, state, limit, deviceBindingId) {
      const db = manager().getKysely<ProjectTables>();
      const page = db
        .selectFrom("projects as project")
        .leftJoin("project_archive as archive", (join) =>
          join
            .onRef("archive.owner", "=", "project.owner")
            .onRef("archive.project_id", "=", "project.id"),
        )
        .select([
          "project.id",
          "project.name",
          "project.updated_at as updatedAt",
          "archive.archived_at as archivedAt",
        ])
        .where("project.owner", "=", owner)
        .where("project.id", ">", after)
        .where(
          ({ fn, val }) =>
            fn<number>("instr", [
              fn<string>("lower", ["project.name"]),
              fn<string>("lower", [val(query)]),
            ]),
          ">",
          0,
        )
        .orderBy("project.id")
        .limit(limit);
      const scoped = deviceBindingId
        ? page.where(({ eb, exists, or, selectFrom }) =>
            or([
              eb("project.created_on_device", "=", deviceBindingId),
              exists(
                selectFrom("project_workspaces as workspace")
                  .select("workspace.project_id")
                  .whereRef("workspace.owner", "=", "project.owner")
                  .whereRef("workspace.project_id", "=", "project.id")
                  .where("workspace.device_binding_id", "=", deviceBindingId),
              ),
            ]),
          )
        : page;
      return (
        state === "all"
          ? scoped
          : scoped.where("archive.archived_at", withState(state), null)
      ).execute();
    },
    async deviceAssociations(owner: string, projectIds: string[]) {
      if (!projectIds.length) return [];
      const db = manager().getKysely<ProjectTables>();
      const [projects, workspaces] = await Promise.all([
        db
          .selectFrom("projects")
          .select(["id", "created_on_device"])
          .where("owner", "=", owner)
          .where("id", "in", projectIds)
          .execute(),
        db
          .selectFrom("project_workspaces")
          .select(["project_id", "device_binding_id"])
          .where("owner", "=", owner)
          .where("project_id", "in", projectIds)
          .execute(),
      ]);
      const creators = new Map(
        projects.map(({ id, created_on_device }) => [id, created_on_device]),
      );
      const associations = workspaces.map(
        ({ project_id, device_binding_id }) => ({
          projectId: project_id,
          deviceId: device_binding_id,
          linked: true,
          createdHere: creators.get(project_id) === device_binding_id,
        }),
      );
      for (const [projectId, deviceId] of creators) {
        if (
          deviceId &&
          !associations.some(
            (row) => row.projectId === projectId && row.deviceId === deviceId,
          )
        )
          associations.push({
            projectId,
            deviceId,
            linked: false,
            createdHere: true,
          });
      }
      return associations;
    },
    async context(owner, id) {
      const em = manager();
      const open = tasks(em, owner, id)
        .where("task.status", "!=", "done")
        .where("archive.task_id", "is", null);
      const results = await open
        .select(taskFields)
        .orderBy("task.updated_at", "desc")
        .orderBy("task.id")
        .limit(20)
        .execute();
      const count = await open
        .select(({ fn }) => fn.countAll<number>().as("n"))
        .executeTakeFirst();
      const latest = await em.findOne(
        ProjectCheckpointEntity,
        projectKey(owner, id),
        { orderBy: { revision: "desc" } },
      );
      const openTaskCount = Number(count?.n ?? 0);
      return {
        tasks: results,
        openTaskCount,
        tasksTruncated: results.length < openTaskCount,
        checkpoint: latest ? checkpoint(latest) : null,
      };
    },
    async rename(owner, id, name) {
      const em = manager();
      const row = await em.findOneOrFail(ProjectEntity, { owner, id });
      await em.upsert(
        ProjectMutationEntity,
        {
          owner,
          operation: "create_identity",
          requestId: id,
          payload: row.name,
          receipt: "{}",
        },
        { onConflictAction: "ignore" },
      );
      await em.nativeUpdate(ProjectEntity, { owner, id }, { name });
    },
    readTask(owner, projectId, taskId) {
      return tasks(manager(), owner, projectId)
        .where("task.id", "=", taskId)
        .select([
          "task.status",
          "task.dependency_id as dependencyTaskId",
          "archive.archived_at as archivedAt",
        ])
        .executeTakeFirst();
    },
    async createsCycle(owner, projectId, dependencyId, taskId) {
      const em = manager();
      const visited = new Set<string>();
      let id: string | null = dependencyId;
      while (id && !visited.has(id)) {
        if (id === taskId) return true;
        visited.add(id);
        const row: { dependencyId?: string | null | undefined } | null =
          await em.findOne(
            ProjectTaskEntity,
            { ...projectKey(owner, projectId), id },
            { fields: ["dependencyId"] },
          );
        id = row?.dependencyId ?? null;
      }
      return false;
    },
    async saveTask(owner, id, { dependencyTaskId, ...task }) {
      const em = manager();
      await em.upsert(ProjectTaskEntity, {
        ...task,
        dependencyId: dependencyTaskId,
        project: em.getReference(ProjectEntity, [owner, id]),
      });
    },
    async saveCheckpoint(owner, projectId, { decisions, blockers, ...data }) {
      const em = manager();
      await em.insert(ProjectCheckpointEntity, {
        ...data,
        project: em.getReference(ProjectEntity, [owner, projectId]),
        decisions: JSON.stringify(decisions),
        blockers: JSON.stringify(blockers),
      });
    },
  };
}

export function historyRepository(manager: Manager): HistoryRepository {
  return {
    ownsProject: (owner, id) => projectExists(manager(), owner, id),
    listTasks(owner, projectId, after, status, state, limit) {
      let page = tasks(manager(), owner, projectId)
        .select([...taskFields, "archive.archived_at as archivedAt"])
        .where("task.id", ">", after)
        .orderBy("task.id")
        .limit(limit);
      if (status !== null) page = page.where("task.status", "=", status);
      if (state !== "all")
        page = page.where("archive.task_id", withState(state), null);
      return page.execute();
    },
    async listCheckpoints(owner, projectId, before, limit) {
      const rows = await manager().find(
        ProjectCheckpointEntity,
        {
          ...projectKey(owner, projectId),
          ...(before === null ? {} : { revision: { $lt: before } }),
        },
        { orderBy: { revision: "desc" }, limit },
      );
      return rows.map(checkpoint);
    },
    getTask: (owner, projectId, taskId) =>
      recordsRepository(manager).readTask(owner, projectId, taskId),
    async hasActiveDependent(owner, projectId, taskId) {
      const row = await tasks(manager(), owner, projectId)
        .where("task.dependency_id", "=", taskId)
        .where("task.status", "!=", "done")
        .where("archive.task_id", "is", null)
        .select("task.id")
        .limit(1)
        .executeTakeFirst();
      return row !== undefined;
    },
    async archiveTask(owner, projectId, taskId, archivedAt) {
      const em = manager();
      await em.insert(ProjectTaskArchiveEntity, {
        task: em.getReference(ProjectTaskEntity, [[owner, projectId], taskId]),
        archivedAt,
      });
    },
    async restoreTask(owner, projectId, taskId) {
      const em = manager();
      const task = em.getReference(ProjectTaskEntity, [
        [owner, projectId],
        taskId,
      ]);
      await em.nativeDelete(ProjectTaskArchiveEntity, { task });
    },
  };
}
