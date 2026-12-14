import type { EntityManager } from "@mikro-orm/sql";
import type { LifecycleRepository } from "../../application/lifecycle.js";
import type { MutationRepository } from "../../application/mutations.js";
import type { ProjectRepository } from "../../application/projects.js";
import type { WorkspaceRepository } from "../../application/workspaces.js";
import type { Project } from "../../domain.js";
import {
  ProjectArchiveEntity,
  ProjectCheckpointEntity,
  ProjectDeleteReceiptEntity,
  ProjectEntity,
  ProjectMemoryEntity,
  ProjectMutationEntity,
  ProjectRetiredRequestEntity,
  ProjectTaskEntity,
  ProjectWorkspaceEntity,
} from "./entities.js";

export type Manager = () => EntityManager;
const key = (owner: string, id: string) => ({ owner, id });
const projectKey = (owner: string, id: string) => ({ project: key(owner, id) });

export async function projectExists(
  em: EntityManager,
  owner: string,
  id: string,
) {
  return (await em.count(ProjectEntity, key(owner, id))) > 0;
}

async function archiveTime(em: EntityManager, owner: string, id: string) {
  return (await em.findOne(ProjectArchiveEntity, projectKey(owner, id)))
    ?.archivedAt;
}

async function toProject(
  em: EntityManager,
  row: ProjectEntity,
): Promise<Project> {
  const { owner, id, name, goal, revision, createdAt } = row;
  const archivedAt = await archiveTime(em, owner, id);
  return {
    id,
    name,
    goal,
    revision,
    createdAt,
    ...(archivedAt === undefined ? {} : { archivedAt }),
  };
}

export function projectRepository(manager: Manager): ProjectRepository {
  return {
    async isRetired(owner, requestHash) {
      return (
        (await manager().count(ProjectRetiredRequestEntity, {
          owner,
          requestHash,
        })) > 0
      );
    },
    async findByRequest(owner, requestId) {
      const em = manager();
      const row = await em.findOne(ProjectEntity, { owner, requestId });
      if (!row) return undefined;
      const original = await em.findOne(ProjectMutationEntity, {
        owner,
        operation: "create_identity",
        requestId: row.id,
      });
      return {
        project: await toProject(em, row),
        creationName: original?.payload ?? row.name,
        ...(row.createdOnDevice
          ? { createdOnDevice: row.createdOnDevice }
          : {}),
      };
    },
    async get(owner, id) {
      const em = manager();
      const row = await em.findOne(ProjectEntity, key(owner, id));
      return row ? toProject(em, row) : undefined;
    },
    async insert(
      owner,
      requestId,
      { id, name, goal, createdAt },
      deviceBindingId,
    ) {
      await manager().insert(ProjectEntity, {
        owner,
        id,
        requestId,
        name,
        goal,
        createdOnDevice: deviceBindingId ?? null,
        createdAt,
        updatedAt: createdAt,
        revision: 1,
      });
    },
  };
}

export function mutationRepository(manager: Manager): MutationRepository {
  return {
    async projectStatus(owner, id) {
      const em = manager();
      const row = await em.findOne(ProjectEntity, key(owner, id));
      return row
        ? {
            revision: row.revision,
            archived: (await archiveTime(em, owner, id)) !== undefined,
          }
        : undefined;
    },
    async findReceipt(owner, operation, requestId) {
      return (
        (await manager().findOne(ProjectMutationEntity, {
          owner,
          operation,
          requestId,
        })) ?? undefined
      );
    },
    async updateRevision(owner, id, revision, updatedAt) {
      await manager().nativeUpdate(ProjectEntity, key(owner, id), {
        revision,
        updatedAt,
      });
    },
    async saveReceipt(owner, operation, requestId, payload, result) {
      await manager().insert(ProjectMutationEntity, {
        owner,
        operation,
        requestId,
        payload,
        receipt: JSON.stringify(result),
      });
    },
  };
}

export function workspaceRepository(manager: Manager): WorkspaceRepository {
  return {
    async get(owner, projectId, deviceBindingId) {
      const rows = await manager().find(
        ProjectWorkspaceEntity,
        {
          ...projectKey(owner, projectId),
          ...(deviceBindingId ? { deviceBindingId } : {}),
        },
        { limit: 2 },
      );
      const row = rows.length === 1 ? rows[0] : undefined;
      if (!row) return undefined;
      return {
        projectId,
        deviceBindingId: row.deviceBindingId,
        folderGrantId: row.folderGrantId,
      };
    },
    async list(owner, projectId) {
      const rows = await manager().find(
        ProjectWorkspaceEntity,
        projectKey(owner, projectId),
      );
      return rows.map(({ deviceBindingId, folderGrantId }) => ({
        projectId,
        deviceBindingId,
        folderGrantId,
      }));
    },
    async ownsActiveProject(owner, id) {
      const em = manager();
      return (
        (await projectExists(em, owner, id)) &&
        (await archiveTime(em, owner, id)) === undefined
      );
    },
    async save(owner, { projectId, deviceBindingId, folderGrantId }, mode) {
      const em = manager();
      await em.upsert(ProjectWorkspaceEntity, {
        project: em.getReference(ProjectEntity, [owner, projectId]),
        deviceBindingId,
        folderGrantId,
        mode,
      });
    },
    async remove(owner, { projectId, ...binding }) {
      return (
        (await manager().nativeDelete(ProjectWorkspaceEntity, {
          ...projectKey(owner, projectId),
          ...binding,
        })) === 1
      );
    },
    async confirmsBinding(owner, { projectId, ...binding }, mode) {
      return (
        (await manager().count(ProjectWorkspaceEntity, {
          ...projectKey(owner, projectId),
          ...binding,
          mode,
        })) > 0
      );
    },
  };
}

type ReceiptTables = {
  project_mutations: {
    owner: string;
    operation: string;
    request_id: string;
    payload: string;
    receipt: string;
  };
  project_memories: { owner: string; project_id: string; id: string };
};

export function lifecycleRepository(manager: Manager): LifecycleRepository {
  const mutations = mutationRepository(manager);
  return {
    async get(owner, id) {
      const em = manager();
      const row = await em.findOne(ProjectEntity, key(owner, id));
      if (!row) return undefined;
      return {
        name: row.name,
        revision: row.revision,
        creationRequestId: row.requestId,
        archivedAt: (await archiveTime(em, owner, id)) ?? null,
      };
    },
    findArchiveReceipt: (owner, requestId) =>
      mutations.findReceipt(owner, "project_archive", requestId),
    async saveArchiveReceipt(owner, requestId, payload, result) {
      await manager().insert(ProjectMutationEntity, {
        owner,
        operation: "project_archive",
        requestId,
        payload,
        receipt: JSON.stringify(result),
      });
    },
    async setArchived(owner, id, archived, revision, at) {
      const em = manager();
      if (archived) {
        await em.insert(ProjectArchiveEntity, {
          project: em.getReference(ProjectEntity, [owner, id]),
          archivedAt: at,
        });
        await em.nativeDelete(ProjectWorkspaceEntity, projectKey(owner, id));
      } else {
        await em.nativeDelete(ProjectArchiveEntity, projectKey(owner, id));
      }
      await mutations.updateRevision(owner, id, revision, at);
    },
    async findDeleteReceipt(owner, requestHash) {
      const row = await manager().findOne(ProjectDeleteReceiptEntity, {
        owner,
        requestHash,
      });
      if (!row) return undefined;
      return {
        fingerprint: row.fingerprint,
        receipt: {
          id: row.projectId,
          revision: row.revision,
          savedAt: row.deletedAt,
        },
      };
    },
    async deleteProject(owner, projectId, creationRequestHash) {
      const em = manager();
      await em.insert(ProjectRetiredRequestEntity, {
        owner,
        requestHash: creationRequestHash,
      });
      const db = em.getKysely<ReceiptTables>();
      await db
        .deleteFrom("project_mutations")
        .where("owner", "=", owner)
        .where(({ and, or, eb, fn, val }) =>
          or([
            and([
              eb("operation", "=", "create_identity"),
              eb("request_id", "=", projectId),
            ]),
            and([
              eb("operation", "in", [
                "project_rename",
                "task_archive",
                "project_archive",
              ]),
              eb(
                fn<string>("json_extract", ["payload", val("$[0]")]),
                "=",
                projectId,
              ),
            ]),
            and([
              eb("operation", "in", ["task", "checkpoint"]),
              eb(
                fn<string>("json_extract", ["payload", val("$.projectId")]),
                "=",
                projectId,
              ),
            ]),
            and([
              eb("operation", "in", [
                "project_memory_create",
                "project_memory_update",
                "project_memory_delete",
              ]),
              eb(
                fn<string>("json_extract", ["receipt", val("$.value.id")]),
                "in",
                db
                  .selectFrom("project_memories")
                  .select("id")
                  .where("owner", "=", owner)
                  .where("project_id", "=", projectId),
              ),
            ]),
          ]),
        )
        .execute();
      await em.nativeDelete(ProjectTaskEntity, projectKey(owner, projectId));
      await em.nativeDelete(
        ProjectCheckpointEntity,
        projectKey(owner, projectId),
      );
      await em.nativeDelete(ProjectEntity, key(owner, projectId));
    },
    async saveDeleteReceipt(
      owner,
      requestHash,
      fingerprint,
      { id, revision, savedAt },
    ) {
      await manager().insert(ProjectDeleteReceiptEntity, {
        owner,
        requestHash,
        fingerprint,
        projectId: id,
        revision,
        deletedAt: savedAt,
      });
    },
  };
}
