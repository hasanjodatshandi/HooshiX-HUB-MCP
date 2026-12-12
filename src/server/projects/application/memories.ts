import { randomUUID } from "node:crypto";
import { checkedText } from "../domain.js";
import type { Memory, MemorySummary, VersionedMemory } from "../domain.js";
import {
  projectFingerprint,
  type Mutation,
  type ProjectChange,
} from "./mutations.js";

export type MemoryRepository = {
  get(
    owner: string,
    projectId: string,
    memoryId: string,
  ): Promise<Memory | undefined>;
  getVersioned(
    owner: string,
    projectId: string,
    memoryId: string,
  ): Promise<VersionedMemory | undefined>;
  ownsProject(owner: string, projectId: string): Promise<boolean>;
  listPage(
    owner: string,
    projectId: string,
    after: string,
    limit: number,
  ): Promise<MemorySummary[]>;
  insert(owner: string, projectId: string, memory: Memory): Promise<void>;
  edit(
    owner: string,
    projectId: string,
    memoryId: string,
    patch: {
      title: string | undefined;
      content: string | undefined;
      updatedAt: number;
    },
  ): Promise<boolean>;
  remove(owner: string, projectId: string, memoryId: string): Promise<boolean>;
};

type MemoryReader = Pick<
  MemoryRepository,
  "get" | "getVersioned" | "ownsProject" | "listPage"
>;
export type MutateMemory = (
  owner: string,
  operation: string,
  input: ProjectChange,
  payload: string,
  apply: (
    repository: Pick<MemoryRepository, "insert" | "edit" | "remove">,
    at: number,
  ) => Promise<string>,
) => Promise<Mutation>;

const limit = 25;

export function createProjectMemories(
  repository: MemoryReader,
  mutate: MutateMemory,
) {
  return {
    get: repository.get,
    getVersioned: repository.getVersioned,
    async list(owner: string, projectId: string, cursor = "") {
      if (!(await repository.ownsProject(owner, projectId)))
        return { kind: "not_found" } as const;
      const rows = await repository.listPage(
        owner,
        projectId,
        cursor,
        limit + 1,
      );
      const memories = rows.slice(0, limit);
      return {
        kind: "ok",
        memories,
        nextCursor: rows.length > limit ? memories.at(-1)!.id : null,
      } as const;
    },
    async create(
      owner: string,
      input: ProjectChange & { title: string; content: string },
    ) {
      const { projectId, title, content, expectedRevision } = input;
      if (!checkedText(title, 240) || !checkedText(content, 16_384))
        return { kind: "invalid_input" } as const;
      // Do not copy note contents into retry receipts: deletion leaves only the operation fingerprint.
      return mutate(
        owner,
        "project_memory_create",
        input,
        projectFingerprint([projectId, title, content, expectedRevision]),
        async (writer, at) => {
          const id = randomUUID();
          await writer.insert(owner, projectId, {
            id,
            title,
            content,
            createdAt: at,
            updatedAt: at,
          });
          return id;
        },
      );
    },
    async update(
      owner: string,
      input: ProjectChange & {
        memoryId: string;
        title?: string | undefined;
        content?: string | undefined;
      },
      isCurrent?: () => boolean,
    ) {
      const { projectId, memoryId, title, content, expectedRevision } = input;
      if (
        (title === undefined && content === undefined) ||
        (title !== undefined && !checkedText(title, 240)) ||
        (content !== undefined && !checkedText(content, 16_384))
      )
        return { kind: "invalid_input" } as const;
      return mutate(
        owner,
        "project_memory_update",
        input,
        projectFingerprint([
          projectId,
          memoryId,
          title ?? null,
          content ?? null,
          expectedRevision,
        ]),
        async (writer, at) => {
          if (isCurrent && !isCurrent()) return "not_found";
          return (await writer.edit(owner, projectId, memoryId, {
            title,
            content,
            updatedAt: at,
          }))
            ? memoryId
            : "not_found";
        },
      );
    },
    async delete(owner: string, input: ProjectChange & { memoryId: string }) {
      const { projectId, memoryId, expectedRevision } = input;
      return mutate(
        owner,
        "project_memory_delete",
        input,
        projectFingerprint([projectId, memoryId, expectedRevision]),
        async (writer) =>
          (await writer.remove(owner, projectId, memoryId))
            ? memoryId
            : "not_found",
      );
    },
  };
}

export type ProjectMemories = ReturnType<typeof createProjectMemories>;
