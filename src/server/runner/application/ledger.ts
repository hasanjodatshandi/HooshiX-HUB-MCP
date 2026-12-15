import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  RunnerIdentity,
  RunnerJob,
  RunnerProject,
  RunnerReport,
  RunnerStatus,
} from "../domain.js";

export type RunnerListEntry = Pick<RunnerJob, "id" | "status" | "percent"> & {
  project: string | null;
};
export type PendingRunnerJob = Pick<RunnerJob, "id" | "status"> & {
  input: RunnerProject;
};

export type RunnerRepository = {
  findCredential(hash: string): Promise<RunnerIdentity | undefined>;
  saveCredential(
    account: string,
    device: string,
    hash: string,
  ): Promise<boolean>;
  revokeCredential(account: string, device: string): Promise<boolean>;
  hasCredential(account: string, device: string): Promise<boolean>;
  findRequest(
    account: string,
    requestId: string,
  ): Promise<{ id: string; device: string } | undefined>;
  findProject(id: string): Promise<RunnerProject | undefined>;
  countJobs(account: string): Promise<number>;
  insertJob(
    account: string,
    device: string,
    id: string,
    requestId: string,
    input?: RunnerProject,
  ): Promise<void>;
  getJob(account: string, id: string): Promise<RunnerJob | undefined>;
  getDeviceJob(
    identity: RunnerIdentity,
    id: string,
  ): Promise<RunnerJob | undefined>;
  listJobs(
    account: string,
    limit: number,
    beforeJobId?: string,
    device?: string,
  ): Promise<RunnerListEntry[]>;
  listReports(
    account: string,
    id: string,
    limit: number,
  ): Promise<RunnerReport[]>;
  listPending(
    identity: RunnerIdentity,
    withProfile: boolean,
  ): Promise<PendingRunnerJob[]>;
  removeFinished(
    account: string,
    id: string,
    device?: string,
  ): Promise<boolean>;
  purgeAccount(account: string): Promise<void>;
  cancelQueued(account: string, id: string): Promise<void>;
  requestCancellation(id: string): Promise<void>;
  isCancellationRequested(id: string): Promise<boolean>;
  wasCancelledBeforeStart(
    identity: RunnerIdentity,
    id: string,
  ): Promise<boolean>;
  saveReport(
    identity: RunnerIdentity,
    id: string,
    previousSequence: number,
    data: RunnerReport,
    retention: number,
  ): Promise<boolean>;
};

export type RunnerStore = RunnerRepository & {
  write<T>(action: (transaction: RunnerRepository) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const requestPattern = /^[a-zA-Z0-9_-]{1,80}$/;
// This is a fixed, bundled workload. The caller cannot supply a command or a filesystem path.
const legacyWorkload = "validate_sample_data";
const projectProfile = "node_build_test_v1";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const reportHistoryLimit = 64;
const stages = new Set<RunnerStatus>([
  "running",
  "complete",
  "failed",
  "cancelled",
  "interrupted",
]);
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function createRunnerLedger(
  store: RunnerStore,
  activeDevice = (_account: string, _device: string) => true,
  allowProject = (_account: string, _device: string, _input: RunnerProject) =>
    false,
) {
  async function authenticate(repository: RunnerRepository, token: string) {
    const who = tokenPattern.test(token)
      ? await repository.findCredential(digest(token))
      : undefined;
    return who && activeDevice(who.account, who.device) ? who : undefined;
  }
  return {
    // Call only after a separately authenticated device has granted Runner access.
    async issue(account: string, device: string, authorize = () => true) {
      if (!account || !device) return;
      const token = randomBytes(32).toString("base64url");
      return (await store.write((tx) =>
        authorize()
          ? tx.saveCredential(account, device, digest(token))
          : Promise.resolve(false),
      ))
        ? token
        : undefined;
    },
    revoke: store.revokeCredential,
    identify: (token: string) => authenticate(store, token),
    async submit(
      account: string,
      device: string,
      requestId: string,
      operation: string,
      input?: RunnerProject,
    ) {
      if (!requestPattern.test(requestId)) return;
      if (
        operation !== projectProfile ||
        !input ||
        !uuid.test(input.projectId) ||
        !uuid.test(input.folderGrantId) ||
        !allowProject(account, device, input)
      )
        return;
      return store.write(async (transaction) => {
        if (
          !activeDevice(account, device) ||
          !(await transaction.hasCredential(account, device))
        )
          return;
        const prior = await transaction.findRequest(account, requestId);
        if (prior) {
          const previous = await transaction.findProject(prior.id);
          return prior.device === device &&
            (input
              ? previous?.projectId === input.projectId &&
                previous.folderGrantId === input.folderGrantId
              : previous === undefined)
            ? { id: prior.id }
            : undefined;
        }
        if ((await transaction.countJobs(account)) >= 1000) return;
        const id = randomUUID();
        await transaction.insertJob(account, device, id, requestId, input);
        return { id };
      });
    },
    result: store.getJob,
    async list(
      account: string,
      limit: number,
      beforeJobId?: string,
      device?: string,
    ) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return;
      if (
        beforeJobId &&
        !(await (device
          ? store.getDeviceJob({ account, device }, beforeJobId)
          : store.getJob(account, beforeJobId)))
      )
        return;
      const records = await store.listJobs(
        account,
        limit + 1,
        beforeJobId,
        device,
      );
      const jobs = records
        .slice(0, limit)
        .map(({ id, status, percent, project }) => ({
          jobId: id,
          operation: project ? projectProfile : legacyWorkload,
          status,
          percent,
        }));
      return {
        jobs,
        nextBeforeJobId: records.length > limit ? jobs.at(-1)!.jobId : null,
      };
    },
    async logs(account: string, id: string, limit: number) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 32) return;
      const job = await store.getJob(account, id);
      if (!job) return;
      const entries = await store.listReports(account, id, limit + 1);
      return {
        jobId: id,
        latest: {
          seq: job.seq,
          status: job.status,
          percent: job.percent,
          output: job.output,
        },
        reports: entries.slice(0, limit).reverse(),
        moreRetainedReports: entries.length > limit,
      };
    },
    removeFinished: (account: string, id: string, device?: string) =>
      store.write((tx) => tx.removeFinished(account, id, device)),
    purgeAccount: (account: string) =>
      store.write((tx) => tx.purgeAccount(account)),
    async cancel(account: string, id: string) {
      return store.write(async (transaction) => {
        const job = await transaction.getJob(account, id);
        if (!job) return;
        if (job.status === "queued") {
          await transaction.cancelQueued(account, id);
          return { status: "cancelled" } as const;
        }
        if (job.status === "running") {
          await transaction.requestCancellation(id);
          return { status: "cancelling" } as const;
        }
        return {
          status: job.status === "cancelled" ? "cancelled" : "finished",
        } as const;
      });
    },
    async cancelledBeforeStart(token: string, id: string) {
      const who = await authenticate(store, token);
      return Boolean(who && (await store.wasCancelledBeforeStart(who, id)));
    },
    // Resend unacknowledged IDs. The runner must record each ID durably before starting work.
    async poll(token: string, withProfile = false) {
      return store.write(async (transaction) => {
        const who = await authenticate(transaction, token);
        if (!who) return undefined;
        const jobs = await transaction.listPending(who, withProfile);
        const accepted = [];
        for (const { id, status, input } of jobs) {
          const revoked = !allowProject(who.account, who.device, input);
          if (revoked && status === "queued") {
            await transaction.cancelQueued(who.account, id);
            continue;
          }
          accepted.push({
            id,
            status,
            operation: projectProfile,
            input,
            ...(revoked || (await transaction.isCancellationRequested(id))
              ? { cancelRequested: true as const }
              : {}),
          });
        }
        return accepted;
      });
    },
    async report(token: string, id: string, data: RunnerReport) {
      if (
        !data ||
        !stages.has(data.status) ||
        !Number.isSafeInteger(data.seq) ||
        data.seq <= 0 ||
        (data.percent !== null &&
          (!Number.isInteger(data.percent) ||
            data.percent < 0 ||
            data.percent > 100)) ||
        (data.output !== null &&
          (typeof data.output !== "string" || data.output.length > 512))
      )
        return false;
      return store.write(async (transaction) => {
        const who = await authenticate(transaction, token);
        if (!who) return false;
        const job = await transaction.getDeviceJob(who, id);
        if (!job) return false;
        if (data.seq === job.seq)
          return (
            data.status === job.status &&
            data.percent === job.percent &&
            data.output === job.output
          );
        if (data.seq < job.seq || !["queued", "running"].includes(job.status))
          return false;
        if (
          job.status === "queued" &&
          data.status !== "running" &&
          data.status !== "cancelled"
        )
          return false;
        if (
          job.percent !== null &&
          data.percent !== null &&
          job.percent > data.percent
        )
          return false;
        return transaction.saveReport(
          who,
          id,
          job.seq,
          data,
          reportHistoryLimit,
        );
      });
    },
    close: store.close,
  };
}

export type RunnerLedger = ReturnType<typeof createRunnerLedger>;
export type CreateRunnerLedger = (
  activeDevice: (account: string, device: string) => boolean,
) => Promise<RunnerLedger>;
