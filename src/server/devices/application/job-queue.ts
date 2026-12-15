import { terminalJobName } from "../../../shared/terminal.cjs";
import { finishedJobStatus } from "../jobs.js";
import { projectPathJobName } from "../../../shared/project-path-rules.cjs";
import { createHash, randomUUID } from "node:crypto";
import deviceJobConfig from "../../../device-job-config.json" with { type: "json" };
import { deviceJobCapacity } from "../../device-job-capacity.js";
import type {
  DeviceJobResult,
  DeviceJobStore,
  DeviceOperation,
} from "../jobs.js";

type Job = { id: string; operation: Pick<DeviceOperation, "name" | "input"> };
type DeviceUnavailable = { error: "device_unavailable" };
const unavailable: DeviceUnavailable = { error: "device_unavailable" };
const patchOperation = "project_apply_patch";
const recoverableMutationResults = new Set([
  patchOperation,
  projectPathJobName,
  "project_write_file",
  "project_edit_file",
  "project_delete_file",
]);
type DeviceJobLane = false | "patch" | "path";
const jobLane = (name: string): DeviceJobLane =>
  name === projectPathJobName
    ? "path"
    : name === patchOperation
      ? "patch"
      : false;
const hour = 60 * 60 * 1_000;
const backgroundJobTimeout = 24 * hour;
const receiptTtl = 2 * 60_000;
const receiptCapacity = 2048;
type Receipt = {
  account: string;
  key: string;
  executor: string;
  hash: string;
  expiresAt: number;
};
type BackgroundState =
  | { status: "queued" | "running" }
  | { status: "complete" | "failed"; result: DeviceJobResult };
type BackgroundJob = {
  account: string;
  device: string;
  operation: DeviceOperation["name"];
  state: BackgroundState;
  expiresAt: number;
};

/**
 * Creates the hub's in-memory job queue. Delivers each job to its assigned device,
 * matches the reply to its request, and expires jobs that do not finish in time.
 * Allows bounded concurrent jobs per device and keeps background results temporarily.
 * An optional durable store records jobs; this queue never executes the operation.
 */
export function createDeviceJobs(
  now = Date.now,
  store?: DeviceJobStore,
  capacity = deviceJobCapacity(),
) {
  const background = new Map<string, BackgroundJob>();
  const receipts = new Map<string, Receipt>();
  const laneSeen = new Map<string, number>();
  const laneKey = (key: string, lane: DeviceJobLane) =>
    lane === "path"
      ? key + ":path-v1"
      : lane === "patch"
        ? key + ":patch-v1"
        : key;
  let tail = Promise.resolve();
  let stopped: Promise<void> | undefined;
  function exclusive<T>(action: () => T | Promise<T>): Promise<T> {
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function prune() {
    for (const [id, receipt] of receipts)
      if (receipt.expiresAt <= now()) receipts.delete(id);
    for (const [key, expires] of laneSeen)
      if (expires <= now()) laneSeen.delete(key);
    for (const [id, entry] of background)
      if (entry.expiresAt <= now()) background.delete(id);
    try {
      await store?.prune();
    } catch {
      /* Leave existing durable records intact. */
    }
  }
  const cleanup = setInterval(() => void exclusive(prune), 60_000);
  cleanup.unref();
  type Pending = {
    account: string;
    job: Job;
    executor: string | undefined;
    complete: (result: unknown) => Promise<boolean>;
    cancel: () => Promise<boolean>;
  };
  const genericFileJobs = new Set([
    "read_file",
    "list_files",
    "write_file",
    "write_transferred_file",
    "edit_file",
    "delete_file",
  ]);
  const jobs = new Map<string, Map<string, Pending>>();
  let activeCount = 0;
  const waiters = new Map<string, (job?: Job) => void>();
  /**
   * Checks capacity and records the job in SQLite when a store is configured.
   * Starts the timeout and delivers the job immediately if its device is waiting.
   * Returns true when accepted, not when finished; receive gets the outcome later.
   */
  async function enqueue<Result extends DeviceJobResult>(
    key: string,
    id: string,
    account: string,
    isBackground: boolean,
    operation: DeviceOperation<Result>,
    timeoutMs: number,
    receive: (result: Result | DeviceUnavailable) => void,
  ) {
    const perDevice = jobs.get(key) ?? new Map<string, Pending>();
    if (
      stopped ||
      perDevice.size >= deviceJobConfig.maxConcurrentDeviceJobs ||
      activeCount >= capacity
    )
      return false;
    try {
      if (
        store &&
        !(await store.add(id, account, operation, isBackground, timeoutMs, key))
      )
        return false;
    } catch {
      return false;
    }
    jobs.set(key, perDevice);
    activeCount++;
    const job = {
      id,
      operation: { name: operation.name, input: operation.input },
    };
    const finish = async (result: Result | DeviceUnavailable) => {
      clearTimeout(timer);
      if (!perDevice.delete(id)) return false;
      activeCount--;
      if (!perDevice.size) jobs.delete(key);
      try {
        if (
          store &&
          !(await store.finish(id, result, isBackground, operation.name))
        ) {
          receive(unavailable);
          return false;
        }
      } catch {
        receive(unavailable);
        return false;
      }
      receive(result);
      return true;
    };
    const cancel = () => finish(unavailable);
    const timer = setTimeout(() => void exclusive(cancel), timeoutMs);
    timer.unref();
    const waiting = waiters.get(laneKey(key, jobLane(operation.name)));
    perDevice.set(id, {
      account,
      job,
      executor: waiting ? "extension" : undefined,
      cancel,
      async complete(payload) {
        let result: Result | undefined;
        try {
          result = operation.parseResult(payload);
        } catch {
          return false;
        }
        if (!result) return false;
        return finish(result);
      },
    });
    if (waiting) await dispatch(key, job, waiting);
    return true;
  }
  /**
   * Records the transition to running before handing the job to a waiting device.
   * If the durable status update fails, cancels the job without sending it.
   * Running means dispatched by the hub, not confirmed as started by the device.
   */
  async function dispatch(key: string, job: Job, send: (job?: Job) => void) {
    try {
      if (store && !(await store.dispatch(job.id)))
        throw new Error("Cannot record dispatch");
    } catch {
      await jobs.get(key)?.get(job.id)?.cancel();
      send();
      return;
    }
    const entry = background.get(job.id);
    if (entry) entry.state = { status: "running" };
    send(job);
  }
  return {
    /**
     * Queues a job and returns a promise for the device's result, not a job ID.
     * Returns device_unavailable if the queue rejects it or the result deadline expires (60 seconds by default).
     */
    run<Result extends DeviceJobResult>(
      key: string,
      operation: DeviceOperation<Result>,
      account = "",
      timeoutMs = 60_000,
    ): Promise<Result | DeviceUnavailable> {
      return new Promise((resolve) => {
        void exclusive(async () => {
          if (
            !(await enqueue(
              key,
              randomUUID(),
              account,
              false,
              operation,
              timeoutMs,
              resolve,
            ))
          )
            resolve(unavailable);
        }).catch(() => resolve(unavailable));
      });
    },
    /**
     * Queues a background job and immediately returns its ID and initial status.
     * Allows up to 24 hours for a result. The owning account can check the job
     * by ID; a finished result is kept for one hour.
     */
    submit(
      account: string,
      key: string,
      operation: DeviceOperation,
      timeoutMs = backgroundJobTimeout,
    ) {
      return exclusive(async () => {
        await prune();
        if (
          background.size >= capacity ||
          [...background.values()].filter((item) => item.account === account)
            .length >= deviceJobConfig.maxConcurrentDeviceJobs
        )
          return undefined;
        const job = { id: randomUUID(), operation };
        const entry: BackgroundJob = {
          account,
          device: key,
          operation: operation.name,
          state: { status: "queued" },
          expiresAt: now() + timeoutMs + hour,
        };
        background.set(job.id, entry);
        const accepted = await enqueue(
          key,
          job.id,
          account,
          true,
          operation,
          timeoutMs,
          (result) => {
            if (store) {
              background.delete(job.id);
              return;
            }
            entry.state = {
              status: finishedJobStatus(operation.name, result),
              result,
            };
            entry.expiresAt = now() + hour;
          },
        );
        if (!accepted) {
          background.delete(job.id);
          return undefined;
        }
        return {
          jobId: job.id,
          operation: entry.operation,
          status: entry.state.status,
        };
      });
    },
    /**
     * Looks up a background job by account and ID in SQLite or memory.
     * Returns status and, when finished, its result or error without waiting.
     * Returns undefined for missing, expired, or other accounts' jobs.
     */
    async result(account: string, jobId: string) {
      if (store) return store.result(account, jobId);
      await exclusive(prune);
      const entry = background.get(jobId);
      return entry?.account === account
        ? { operation: entry.operation, ...entry.state }
        : undefined;
    },
    /**
     * Lists an account's finished, unexpired background jobs, including failures.
     * Returns only IDs, operation names, and statuses; use result() for the outcome.
     */
    async ready(account: string) {
      if (store) return store.ready(account);
      await exclusive(prune);
      return [...background.entries()]
        .filter(
          ([, entry]) => entry.account === account && "result" in entry.state,
        )
        .sort(
          ([aId, a], [bId, b]) =>
            b.expiresAt - a.expiresAt || aId.localeCompare(bId),
        )
        .map(([jobId, entry]) => ({
          jobId,
          operation: entry.operation,
          status: entry.state.status,
        }));
    },
    listBackground(account: string, before?: string, device?: string) {
      return exclusive(async () => {
        if (store) return store.listBackground(account, before, device);
        await prune();
        return [...background.entries()]
          .filter(
            ([id, entry]) =>
              entry.account === account &&
              (device === undefined || entry.device === device) &&
              (!before || id > before),
          )
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, 26)
          .map(([jobId, entry]) => ({
            jobId,
            operation: entry.operation,
            status: entry.state.status,
          }));
      });
    },
    removeFinished(account: string, id: string, device?: string) {
      return exclusive(async () => {
        if (store) return store.removeFinished(account, id, device);
        const entry = background.get(id);
        return (
          entry?.account === account &&
          (device === undefined || entry.device === device) &&
          "result" in entry.state &&
          background.delete(id)
        );
      });
    },
    /**
     * Delivers the next unsent job for this device without waiting for earlier jobs to finish.
     * If none is available, waits up to 12 seconds for a new job, or until the request is aborted.
     */
    pathReady(key: string) {
      return (laneSeen.get(laneKey(key, "path")) ?? 0) > now();
    },
    patchReady(key: string) {
      return (laneSeen.get(laneKey(key, "patch")) ?? 0) > now();
    },
    next(
      key: string,
      signal: AbortSignal,
      lane: DeviceJobLane = false,
      runner?: {
        executor: string;
        files: boolean;
        workFolder: boolean;
        canClaim(): boolean;
      },
    ): Promise<Job | undefined> {
      const laneKeyValue = laneKey(key, lane);
      if (
        lane &&
        (!runner || (runner.files && runner.canClaim())) &&
        !stopped &&
        !signal.aborted &&
        (laneSeen.has(laneKeyValue) || laneSeen.size < capacity)
      )
        laneSeen.set(laneKeyValue, now() + 35_000);
      return new Promise((resolve) => {
        void exclusive(async () => {
          if (
            stopped ||
            signal.aborted ||
            waiters.has(laneKeyValue) ||
            waiters.size >= capacity ||
            (runner && !runner.canClaim())
          )
            return resolve(undefined);
          const pending = [...(jobs.get(key)?.values() ?? [])].find(
            (item) =>
              item.executor === undefined &&
              jobLane(item.job.operation.name) === lane &&
              (!runner ||
                (runner.files
                  ? item.job.operation.name.startsWith("project_") ||
                    (runner.workFolder &&
                      genericFileJobs.has(item.job.operation.name))
                  : item.job.operation.name === terminalJobName)),
          );
          if (pending) {
            pending.executor = runner?.executor ?? "extension";
            return dispatch(key, pending.job, resolve);
          }
          if (runner) return resolve(undefined);
          const finish = (job?: Job) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            waiters.delete(laneKeyValue);
            resolve(job);
          };
          const cancel = () => finish();
          const timer = setTimeout(cancel, 12_000);
          waiters.set(laneKeyValue, finish);
          signal.addEventListener("abort", cancel, { once: true });
        }).catch(() => resolve(undefined));
      });
    },
    /**
     * Matches the reply to a job already sent to this device and validates the result.
     * An accepted reply ends the wait, even if it reports an operation error.
     */
    complete(key: string, id: string, result: unknown, executor = "extension") {
      return exclusive(async () => {
        const pending = jobs.get(key)?.get(id);
        const previous =
          executor === "extension" ? receipts.get(id) : undefined;
        if (
          !pending &&
          (!previous ||
            previous.expiresAt <= now() ||
            previous.key !== key ||
            previous.executor !== executor)
        )
          return false;
        if (pending && pending.executor !== executor) return false;
        const encoded = JSON.stringify(result);
        if (encoded === undefined) return false;
        const hash = createHash("sha256").update(encoded).digest("base64url");
        if (!pending) return previous?.hash === hash;
        if (!(await pending.complete(result))) return false;
        if (
          executor !== "extension" ||
          !recoverableMutationResults.has(pending.job.operation.name)
        )
          return true;
        // An ACK can disappear after the hub has accepted the result. Remember
        // only its digest and owner, never the full payload, for bounded replay.
        if (receipts.size >= receiptCapacity)
          receipts.delete(receipts.keys().next().value!);
        receipts.set(id, {
          account: pending.account,
          key,
          executor,
          hash,
          expiresAt: now() + receiptTtl,
        });
        return true;
      });
    },
    /**
     * Stops cleanup, releases devices waiting for jobs, and resolves active waits as unavailable.
     * Clears in-memory state and closes SQLite without deleting the database.
     * Does not stop work already running on a device.
     */
    close() {
      if (stopped) return stopped;
      clearInterval(cleanup);
      stopped = exclusive(async () => {
        for (const waiting of waiters.values()) waiting();
        for (const perDevice of jobs.values())
          for (const pending of perDevice.values()) await pending.cancel();
        receipts.clear();
        background.clear();
        laneSeen.clear();
        await store?.close();
      });
      return stopped;
    },
    /**
     * Releases this device's pending request for work and resolves its active jobs as unavailable.
     * Leaves other devices alone. Does not stop work already running on the device.
     */
    cancel(key: string) {
      return exclusive(async () => {
        waiters.get(key)?.();
        for (const lane of ["patch", "path"] as const) {
          const keyForLane = laneKey(key, lane);
          waiters.get(keyForLane)?.();
          laneSeen.delete(keyForLane);
        }
        for (const pending of jobs.get(key)?.values() ?? [])
          await pending.cancel();
      });
    },
    purgeAccount(account: string) {
      return exclusive(async () => {
        for (const perDevice of jobs.values())
          for (const pending of perDevice.values())
            if (pending.account === account) await pending.cancel();
        for (const [id, entry] of background)
          if (entry.account === account) background.delete(id);
        for (const [id, receipt] of receipts)
          if (receipt.account === account) receipts.delete(id);
        await store?.purgeAccount(account);
      });
    },
  };
}

export type DeviceJobs = ReturnType<typeof createDeviceJobs>;
