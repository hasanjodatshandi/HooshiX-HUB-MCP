import { checkedText } from "../domain.js";
import {
  projectFingerprint,
  type ProjectChange,
  type ProjectTransaction,
} from "./mutations.js";

type ArchiveInput = ProjectChange & { archived: boolean };
type DeleteInput = ProjectChange & { confirmName?: string | undefined };
export type LifecycleReceipt = {
  id: string;
  revision: number;
  savedAt: number;
};
export type LifecycleResult =
  | { kind: "ok"; value: LifecycleReceipt }
  | {
      kind:
        | "invalid_input"
        | "not_found"
        | "conflict"
        | "archive_required"
        | "name_mismatch";
    };

export type LifecycleProject = {
  name: string;
  revision: number;
  creationRequestId: string;
  archivedAt: number | null;
};
export type LifecycleRepository = {
  get(owner: string, projectId: string): Promise<LifecycleProject | undefined>;
  findArchiveReceipt(
    owner: string,
    requestId: string,
  ): Promise<{ payload: string; receipt: string } | undefined>;
  saveArchiveReceipt(
    owner: string,
    requestId: string,
    payload: string,
    result: LifecycleResult,
  ): Promise<void>;
  setArchived(
    owner: string,
    projectId: string,
    archived: boolean,
    revision: number,
    at: number,
  ): Promise<void>;
  findDeleteReceipt(
    owner: string,
    requestHash: string,
  ): Promise<{ fingerprint: string; receipt: LifecycleReceipt } | undefined>;
  deleteProject(
    owner: string,
    projectId: string,
    creationRequestHash: string,
  ): Promise<void>;
  saveDeleteReceipt(
    owner: string,
    requestHash: string,
    fingerprint: string,
    receipt: LifecycleReceipt,
  ): Promise<void>;
};

export function createProjectLifecycle(
  repository: LifecycleRepository,
  write: ProjectTransaction,
  now: () => number,
) {
  function valid(input: ProjectChange) {
    return (
      Number.isSafeInteger(input.expectedRevision) &&
      input.expectedRevision >= 1 &&
      input.expectedRevision < Number.MAX_SAFE_INTEGER &&
      checkedText(input.requestId, 128)
    );
  }

  return {
    async archiveProject(
      owner: string,
      input: ArchiveInput,
    ): Promise<LifecycleResult> {
      if (!valid(input)) return { kind: "invalid_input" };
      return write(async () => {
        const { projectId, requestId, expectedRevision, archived } = input;
        const row = await repository.get(owner, projectId);
        if (!row) return { kind: "not_found" };
        const payload = JSON.stringify([projectId, expectedRevision, archived]);
        const prior = await repository.findArchiveReceipt(owner, requestId);
        if (prior)
          return prior.payload === payload
            ? (JSON.parse(prior.receipt) as LifecycleResult)
            : { kind: "conflict" };
        if (
          row.revision !== expectedRevision ||
          (row.archivedAt !== null) === archived
        )
          return { kind: "conflict" };
        const savedAt = now();
        const revision = expectedRevision + 1;
        await repository.setArchived(
          owner,
          projectId,
          archived,
          revision,
          savedAt,
        );
        const result = {
          kind: "ok",
          value: { id: projectId, revision, savedAt },
        } as const;
        await repository.saveArchiveReceipt(owner, requestId, payload, result);
        return result;
      });
    },
    async deleteProject(
      owner: string,
      input: DeleteInput,
    ): Promise<LifecycleResult> {
      if (
        !valid(input) ||
        (input.confirmName !== undefined &&
          !checkedText(input.confirmName, 240))
      )
        return { kind: "invalid_input" };
      return write(async () => {
        const { projectId, requestId, expectedRevision, confirmName } = input;
        const requestHash = projectFingerprint([requestId]);
        const fingerprint = projectFingerprint([
          projectId,
          expectedRevision,
          confirmName,
        ]);
        const prior = await repository.findDeleteReceipt(owner, requestHash);
        if (prior)
          return prior.fingerprint === fingerprint
            ? { kind: "ok", value: prior.receipt }
            : { kind: "conflict" };
        const row = await repository.get(owner, projectId);
        if (!row) return { kind: "not_found" };
        if (row.revision !== expectedRevision) return { kind: "conflict" };
        if (row.archivedAt === null) return { kind: "archive_required" };
        if (confirmName !== undefined && row.name !== confirmName)
          return { kind: "name_mismatch" };
        const savedAt = now();
        const revision = expectedRevision + 1;
        const receipt = { id: projectId, revision, savedAt };
        await repository.deleteProject(
          owner,
          projectId,
          projectFingerprint([row.creationRequestId]),
        );
        await repository.saveDeleteReceipt(
          owner,
          requestHash,
          fingerprint,
          receipt,
        );
        return { kind: "ok", value: receipt };
      });
    },
  };
}
