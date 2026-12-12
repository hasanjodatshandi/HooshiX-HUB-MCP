import {
  LoadStrategy,
  LockMode,
  UniqueConstraintViolationException,
  type EntityManager,
} from "@mikro-orm/sql";
import {
  createProjectMemories,
  type MutateMemory,
} from "../../application/memories.js";
import {
  finishProjectMutation,
  projectMutationOutcome,
  validProjectChange,
  type Mutation,
} from "../../application/mutations.js";
import type { Memory } from "../../domain.js";
import {
  ProjectArchiveEntity,
  ProjectEntity,
  ProjectMemoryEntity,
  ProjectMutationEntity,
} from "./entities.js";

function readMemory({
  id,
  title,
  content,
  createdAt,
  updatedAt,
}: ProjectMemoryEntity): Memory {
  return { id, title, content, createdAt, updatedAt };
}

function memoryWriter(em: EntityManager) {
  return {
    async insert(owner: string, projectId: string, memory: Memory) {
      await em.insert(ProjectMemoryEntity, {
        ...memory,
        project: em.getReference(ProjectEntity, [owner, projectId]),
      });
    },
    async edit(
      owner: string,
      projectId: string,
      id: string,
      patch: {
        title: string | undefined;
        content: string | undefined;
        updatedAt: number;
      },
    ) {
      const { title, content, updatedAt } = patch;
      return (
        (await em.nativeUpdate(
          ProjectMemoryEntity,
          { project: { owner, id: projectId }, id },
          {
            ...(title === undefined ? {} : { title }),
            ...(content === undefined ? {} : { content }),
            updatedAt,
          },
        )) === 1
      );
    },
    async remove(owner: string, projectId: string, id: string) {
      return (
        (await em.nativeDelete(ProjectMemoryEntity, {
          project: { owner, id: projectId },
          id,
        })) === 1
      );
    },
  };
}

export function ormProjectMemories(
  em: EntityManager,
  now: () => number,
  projectLock?: LockMode.PESSIMISTIC_WRITE,
) {
  const mutate: MutateMemory = async (
    owner,
    operation,
    input,
    payload,
    apply,
  ) => {
    if (!validProjectChange(input)) return { kind: "invalid_input" };
    const { projectId, requestId, expectedRevision } = input;
    const write = () =>
      em.fork().transactional<Mutation>(async (transaction) => {
        const project = await transaction.findOne(
          ProjectEntity,
          { owner, id: projectId },
          projectLock === undefined ? {} : { lockMode: projectLock },
        );
        if (!project) return { kind: "not_found" };
        const prior = await transaction.findOne(ProjectMutationEntity, {
          owner,
          operation,
          requestId,
        });
        const archived = prior
          ? false
          : !!(await transaction.findOne(ProjectArchiveEntity, {
              project: { owner, id: projectId },
            }));
        const outcome = projectMutationOutcome(
          { revision: project.revision, archived },
          prior ?? undefined,
          expectedRevision,
          payload,
        );
        if (outcome) return outcome;
        const at = now();
        const revision = expectedRevision + 1;
        const result = finishProjectMutation(
          await apply(memoryWriter(transaction), at),
          revision,
          at,
        );
        if (result.kind !== "ok") return result;
        await transaction.nativeUpdate(
          ProjectEntity,
          { owner, id: projectId },
          { revision, updatedAt: at },
        );
        await transaction.insert(ProjectMutationEntity, {
          owner,
          operation,
          requestId,
          payload,
          receipt: JSON.stringify(result),
        });
        return result;
      });
    try {
      return await write();
    } catch (error) {
      // If two projects raced for the same account-wide request ID, read its committed receipt.
      if (error instanceof UniqueConstraintViolationException) return write();
      throw error;
    }
  };

  return createProjectMemories(
    {
      async get(owner, projectId, id) {
        const row = await em.fork().findOne(ProjectMemoryEntity, {
          project: { owner, id: projectId },
          id,
        });
        return row ? readMemory(row) : undefined;
      },
      async getVersioned(owner, projectId, id) {
        // A joined read returns the note and revision from the same database snapshot.
        const row = await em.fork().findOne(
          ProjectMemoryEntity,
          {
            project: { owner, id: projectId },
            id,
          },
          { populate: ["project"], strategy: LoadStrategy.JOINED },
        );
        return row
          ? { ...readMemory(row), revision: row.project.revision }
          : undefined;
      },
      async ownsProject(owner, id) {
        return !!(await em
          .fork()
          .findOne(ProjectEntity, { owner, id }, { fields: ["id"] }));
      },
      async listPage(owner, projectId, after, limit) {
        const notes = await em.fork().find(
          ProjectMemoryEntity,
          {
            project: { owner, id: projectId },
            id: { $gt: after },
          },
          {
            fields: ["id", "title", "createdAt", "updatedAt"],
            orderBy: { id: "asc" },
            limit,
          },
        );
        return notes.map(({ id, title, createdAt, updatedAt }) => ({
          id,
          title,
          createdAt,
          updatedAt,
        }));
      },
    },
    mutate,
  );
}
