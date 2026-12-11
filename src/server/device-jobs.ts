import { projectPathJobName } from "../extension/project-path-rules.cjs";
import { randomUUID } from "node:crypto";
import deviceJobConfig from "../device-job-config.json" with { type: "json" };
import { deviceJobCapacity } from "./device-job-capacity.js";
import type { DeviceJobStore } from "./device-job-store.js";

// The queue transports only a name and input. Validation stays in the operation definition.
export type DeviceJobResult = Record<string, unknown>;
export type DeviceOperation<Result extends DeviceJobResult = DeviceJobResult> =
  {
    name: string;
    input: Record<string, unknown>;
    journalInput?: Record<string, unknown>; // Safe substitute for sensitive request data on disk.
    parseResult(payload: unknown): Result | undefined;
  };
type Job = { id: string; operation: Pick<DeviceOperation, "name" | "input"> };
type DeviceUnavailable = { error: "device_unavailable" };
const unavailable: DeviceUnavailable = { error: "device_unavailable" };
const terminalOperation = "terminal_reviewed_v2";
const patchOperation = "project_apply_patch";
type DeviceJobLane = boolean | "patch" | "path";
const jobLane = (name:string): DeviceJobLane => name === projectPathJobName ? "path" : name === patchOperation ? "patch" : name === terminalOperation;
const hour = 60 * 60 * 1_000;
const backgroundJobTimeout = 24 * hour;
type BackgroundState =
  | { status: "queued" | "running" }
  | { status: "complete" | "failed"; result: DeviceJobResult };
type BackgroundJob = {
  account: string;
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
  const terminalSeen = new Map<string, number>();
  const laneKey = (key: string, lane: DeviceJobLane) => lane === "path" ? key + ":path-v1" : lane === "patch" ? key + ":patch-v1" : lane ? key + ":terminal-v2" : key;
  function prune() {
    for (const [key, expires] of terminalSeen) if (expires <= now()) terminalSeen.delete(key);
    for (const [id, entry] of background)
      if (entry.expiresAt <= now()) background.delete(id);
    try {
      store?.prune();
    } catch {
      /* Leave existing durable records intact. */
    }
  }
  const cleanup = setInterval(prune, 60_000);
  cleanup.unref();
  type Pending = {
    job: Job;
    sent: boolean;
    complete: (result: unknown) => boolean;
    cancel: () => void;
  };
  const jobs = new Map<string, Map<string, Pending>>();
  let activeCount = 0;
  const waiters = new Map<string, (job?: Job) => void>();
  /**
   * Checks capacity and records the job in SQLite when a store is configured.
   * Starts the timeout and delivers the job immediately if its device is waiting.
   * Returns true when accepted, not when finished; receive gets the outcome later.
   */
  function enqueue<Result extends DeviceJobResult>(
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
      perDevice.size >= deviceJobConfig.maxConcurrentDeviceJobs ||
      activeCount >= capacity
    )
      return false;
    try {
      if (store && !store.add(id, account, operation, isBackground, timeoutMs))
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
    const finish = (result: Result | DeviceUnavailable) => {
      clearTimeout(timer);
      if (!perDevice.delete(id)) return;
      activeCount--;
      if (!perDevice.size) jobs.delete(key);
      try {
        if (store && !store.finish(id, result, isBackground)) {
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
    const timer = setTimeout(cancel, timeoutMs);
    timer.unref();
    const waiting = waiters.get(laneKey(key, jobLane(operation.name)));
    perDevice.set(id, {
      job,
      sent: !!waiting,
      cancel,
      complete(payload) {
        let result: Result | undefined;
        try {
          result = operation.parseResult(payload);
        } catch {
          return false;
        }
        if (!result) return false;
        return finish(result) === true;
      },
    });
    if (waiting) dispatch(key, job, waiting);
    return true;
  }
  /**
   * Records the transition to running before handing the job to a waiting device.
   * If the durable status update fails, cancels the job without sending it.
   * Running means dispatched by the hub, not confirmed as started by the device.
   */
  function dispatch(key: string, job: Job, send: (job?: Job) => void) {
    try {
      if (store && !store.dispatch(job.id))
        throw new Error("Cannot record dispatch");
    } catch {
      jobs.get(key)?.get(job.id)?.cancel();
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
        if (
          !enqueue(
            key,
            randomUUID(),
            account,
            false,
            operation,
            timeoutMs,
            resolve,
          )
        )
          resolve(unavailable);
      });
    },
    /**
     * Queues a background job and immediately returns its ID and initial status.
     * Allows up to 24 hours for a result. The owning account can check the job
     * by ID; a finished result is kept for one hour.
     */
    submit(account: string, key: string, operation: DeviceOperation, timeoutMs = backgroundJobTimeout) {
      prune();
      if (
        background.size >= capacity ||
        [...background.values()].filter((item) => item.account === account)
          .length >= deviceJobConfig.maxConcurrentDeviceJobs
      )
        return undefined;
      const job = { id: randomUUID(), operation };
      const entry: BackgroundJob = {
        account,
        operation: operation.name,
        state: { status: "queued" },
        expiresAt: now() + timeoutMs + hour,
      };
      background.set(job.id, entry);
      const accepted = enqueue(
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
            status: "error" in result ? "failed" : "complete",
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
    },
    /**
     * Looks up a background job by account and ID in SQLite or memory.
     * Returns status and, when finished, its result or error without waiting.
     * Returns undefined for missing, expired, or other accounts' jobs.
     */
    result(account: string, jobId: string) {
      if (store) return store.result(account, jobId);
      prune();
      const entry = background.get(jobId);
      return entry?.account === account
        ? { operation: entry.operation, ...entry.state }
        : undefined;
    },
    /**
     * Lists an account's finished, unexpired background jobs, including failures.
     * Returns only IDs, operation names, and statuses; use result() for the outcome.
     */
    ready(account: string) {
      if (store) return store.ready(account);
      prune();
      return [...background.entries()]
        .filter(
          ([, entry]) => entry.account === account && "result" in entry.state,
        )
        .map(([jobId, entry]) => ({
          jobId,
          operation: entry.operation,
          status: entry.state.status,
        }));
    },
    /**
     * Delivers the next unsent job for this device without waiting for earlier jobs to finish.
     * If none is available, waits up to 12 seconds for a new job, or until the request is aborted.
     */
    terminalReady(key: string) { return (terminalSeen.get(laneKey(key,true)) ?? 0) > now(); },
    pathReady(key: string) { return (terminalSeen.get(laneKey(key, "path")) ?? 0) > now(); },
    patchReady(key:string) { return (terminalSeen.get(laneKey(key,"patch")) ?? 0) > now(); },
    next(key: string, signal: AbortSignal, terminal: DeviceJobLane = false): Promise<Job | undefined> {
      const lane = laneKey(key, terminal);
      if (terminal && !signal.aborted && (terminalSeen.has(lane) || terminalSeen.size < capacity)) terminalSeen.set(lane, now() + 35_000);
      if (signal.aborted || waiters.has(lane) || waiters.size >= capacity)
        return Promise.resolve(undefined);
      const pending = [...(jobs.get(key)?.values() ?? [])].find(
        (item) => !item.sent && jobLane(item.job.operation.name) === terminal,
      );
      if (pending) {
        pending.sent = true;
        return new Promise((resolve) => dispatch(key, pending.job, resolve));
      }
      return new Promise((resolve) => {
        const finish = (job?: Job) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          waiters.delete(lane);
          resolve(job);
        };
        const cancel = () => finish();
        const timer = setTimeout(cancel, 12_000);
        waiters.set(lane, finish);
        signal.addEventListener("abort", cancel, { once: true });
      });
    },
    /**
     * Matches the reply to a job already sent to this device and validates the result.
     * An accepted reply ends the wait, even if it reports an operation error.
     */
    complete(key: string, id: string, result: unknown) {
      const pending = jobs.get(key)?.get(id);
      return pending?.sent ? pending.complete(result) : false;
    },
    /**
     * Stops cleanup, releases devices waiting for jobs, and resolves active waits as unavailable.
     * Clears in-memory state and closes SQLite without deleting the database.
     * Does not stop work already running on a device.
     */
    close() {
      clearInterval(cleanup);
      for (const waiting of waiters.values()) waiting();
      for (const perDevice of jobs.values())
        for (const pending of perDevice.values()) pending.cancel();
      background.clear();
      terminalSeen.clear();
      store?.close();
    },
    /**
     * Releases this device's pending request for work and resolves its active jobs as unavailable.
     * Leaves other devices alone. Does not stop work already running on the device.
     */
    cancel(key: string) {
      waiters.get(key)?.();
      waiters.get(laneKey(key, true))?.();
      waiters.get(laneKey(key, "patch"))?.();
      waiters.get(laneKey(key, "path"))?.();
      terminalSeen.delete(laneKey(key,true));
      terminalSeen.delete(laneKey(key,"patch"));
      terminalSeen.delete(laneKey(key,"path"));
      for (const pending of jobs.get(key)?.values() ?? []) pending.cancel();
    },
  };
}

export type DeviceJobs = ReturnType<typeof createDeviceJobs>;
