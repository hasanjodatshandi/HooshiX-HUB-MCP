import { randomUUID } from "node:crypto";
import { checkedText } from "../domain.js";
import type { Project } from "../domain.js";
import { projectFingerprint, type ProjectTransaction } from "./mutations.js";

export type ProjectRepository = {
  isRetired(owner: string, requestHash: string): Promise<boolean>;
  findByRequest(
    owner: string,
    requestId: string,
  ): Promise<
    | { project: Project; creationName: string; createdOnDevice?: string }
    | undefined
  >;
  get(owner: string, projectId: string): Promise<Project | undefined>;
  insert(
    owner: string,
    requestId: string,
    project: Project,
    deviceBindingId?: string,
  ): Promise<void>;
};

export type CreateInput = { name: string; goal: string; requestId: string };
export type CreateResult =
  | { kind: "ok"; project: Project }
  | { kind: "conflict" | "invalid_input" };

export function createProjects(
  repository: ProjectRepository,
  write: ProjectTransaction,
  now: () => number,
) {
  return {
    async create(
      owner: string,
      input: CreateInput,
      deviceBindingId?: string,
    ): Promise<CreateResult> {
      if (
        !checkedText(owner, 256) ||
        !checkedText(input.name, 240) ||
        !checkedText(input.goal, 4000) ||
        !checkedText(input.requestId, 128)
      )
        return { kind: "invalid_input" };
      const { name, goal, requestId } = input;
      return write(async () => {
        if (await repository.isRetired(owner, projectFingerprint([requestId])))
          return { kind: "conflict" };
        const prior = await repository.findByRequest(owner, requestId);
        if (prior)
          return prior.creationName === name &&
            prior.project.goal === goal &&
            prior.createdOnDevice === deviceBindingId
            ? { kind: "ok", project: prior.project }
            : { kind: "conflict" };
        const created = {
          id: randomUUID(),
          name,
          goal,
          revision: 1,
          createdAt: now(),
        };
        await repository.insert(owner, requestId, created, deviceBindingId);
        return { kind: "ok", project: created };
      });
    },
    async get(owner: string, id: string): Promise<Project | undefined> {
      if (!checkedText(owner, 256) || !checkedText(id, 64)) return undefined;
      return await repository.get(owner, id);
    },
  };
}
