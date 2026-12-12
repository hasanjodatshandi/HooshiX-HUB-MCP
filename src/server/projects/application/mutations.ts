import { createHash } from "node:crypto";
import { checkedText } from "../domain.js";

export type ProjectChange = {
  projectId: string;
  expectedRevision: number;
  requestId: string;
};

export type MutationError =
  | "not_found"
  | "conflict"
  | "invalid_input"
  | "project_archived";
export type Mutation =
  | { kind: "ok"; value: { id: string; revision: number; savedAt: number } }
  | { kind: MutationError };

export type MutateProject = (
  owner: string,
  operation: string,
  input: ProjectChange,
  payload: string,
  apply: (at: number, revision: number) => Promise<string | MutationError>,
) => Promise<Mutation>;

export type ProjectTransaction = <T>(action: () => Promise<T>) => Promise<T>;

export function projectFingerprint(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

type ProjectStatus = { revision: number; archived: boolean };
type ProjectReceipt = { payload: string; receipt: string };

export function validProjectChange(input: ProjectChange) {
  return (
    checkedText(input.requestId, 128) &&
    Number.isSafeInteger(input.expectedRevision) &&
    input.expectedRevision >= 1
  );
}

export function projectMutationOutcome(
  current: ProjectStatus | undefined,
  prior: ProjectReceipt | undefined,
  expectedRevision: number,
  payload: string,
): Mutation | undefined {
  if (!current) return { kind: "not_found" };
  if (prior)
    return prior.payload === payload
      ? (JSON.parse(prior.receipt) as Mutation)
      : { kind: "conflict" };
  if (current.archived) return { kind: "project_archived" };
  if (current.revision !== expectedRevision) return { kind: "conflict" };
}

export function finishProjectMutation(
  id: string,
  revision: number,
  savedAt: number,
): Mutation {
  if (
    id === "not_found" ||
    id === "conflict" ||
    id === "invalid_input" ||
    id === "project_archived"
  )
    return { kind: id };
  return { kind: "ok", value: { id, revision, savedAt } };
}

export type MutationRepository = {
  projectStatus(
    owner: string,
    projectId: string,
  ): Promise<ProjectStatus | undefined>;
  findReceipt(
    owner: string,
    operation: string,
    requestId: string,
  ): Promise<ProjectReceipt | undefined>;
  updateRevision(
    owner: string,
    projectId: string,
    revision: number,
    at: number,
  ): Promise<void>;
  saveReceipt(
    owner: string,
    operation: string,
    requestId: string,
    payload: string,
    result: Mutation,
  ): Promise<void>;
};

export function createProjectMutation(
  repository: MutationRepository,
  write: ProjectTransaction,
  now: () => number,
): MutateProject {
  // Commit the record, revision and retry receipt together; no success escapes before COMMIT.
  return async (owner, operation, input, payload, apply) => {
    if (!validProjectChange(input)) return { kind: "invalid_input" };
    return write(async () => {
      const current = await repository.projectStatus(owner, input.projectId);
      if (!current) return { kind: "not_found" };
      const prior = await repository.findReceipt(
        owner,
        operation,
        input.requestId,
      );
      const outcome = projectMutationOutcome(
        current,
        prior,
        input.expectedRevision,
        payload,
      );
      if (outcome) return outcome;
      const revision = input.expectedRevision + 1;
      const at = now();
      const result = finishProjectMutation(
        await apply(at, revision),
        revision,
        at,
      );
      if (result.kind !== "ok") return result;
      await repository.updateRevision(owner, input.projectId, revision, at);
      await repository.saveReceipt(
        owner,
        operation,
        input.requestId,
        payload,
        result,
      );
      return result;
    });
  };
}
