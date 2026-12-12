import {
  jobId,
  parseJobs,
  operation,
  profile,
  type NodeTask,
  type RunProfile,
  type State,
  type Transport,
  type Update,
} from "./protocol.cjs";

export type LocalRunnerStore = {
  state(id: string): Promise<(Update & { ack: number }) | undefined>;
  activeCount(): Promise<number>;
  pendingReports(): Promise<Update[]>;
  acknowledge(id: string, seq: number): Promise<void>;
  cancelBeforeStart(id: string): Promise<void>;
  accept(id: string, message: string, input?: NodeTask): Promise<void>;
  advance(
    status: State,
    percent: number,
    output: string,
    id: string,
  ): Promise<boolean>;
  availableValidation(): Promise<Update[]>;
  pendingProfiles(): Promise<(NodeTask & { id: string; started: boolean })[]>;
  markProfileStarted(id: string): Promise<boolean>;
  close(): Promise<void>;
};

export function createRunnerSync(
  store: LocalRunnerStore,
  transport: Transport,
  runProfile?: RunProfile,
) {
  const working = new Map<
    string,
    { controller: AbortController; task: Promise<void>; cancelled: boolean }
  >();
  let stopped = false;
  async function tickProfiles() {
    if (!runProfile || stopped) return;
    for (const row of await store.pendingProfiles()) {
      if (working.has(row.id)) continue;
      if (row.started) {
        await store.advance(
          "interrupted",
          0,
          "Project build and test interrupted before recovery",
          row.id,
        );
        continue;
      }
      if (working.size >= 1 || !(await store.markProfileStarted(row.id)))
        continue;
      const controller = new AbortController();
      const worker = { controller, cancelled: false, task: Promise.resolve() };
      worker.task = Promise.resolve()
        .then(() =>
          runProfile(
            {
              projectId: row.projectId,
              folderGrantId: row.folderGrantId,
            },
            controller.signal,
          ),
        )
        .then(
          async (result) => {
            await store.advance(
              worker.cancelled ? "cancelled" : result.status,
              worker.cancelled ? 0 : result.percent,
              worker.cancelled
                ? "Project build and test cancelled"
                : result.output,
              row.id,
            );
          },
          async () => {
            await store.advance(
              worker.cancelled ? "cancelled" : "failed",
              0,
              worker.cancelled
                ? "Project build and test cancelled"
                : "Project build worker unavailable",
              row.id,
            );
          },
        )
        .finally(() => working.delete(row.id));
      working.set(row.id, worker);
    }
  }
  let syncing = false;
  async function sendPending() {
    for (const row of await store.pendingReports()) {
      const response = await transport("report", row);
      if (
        response &&
        typeof response === "object" &&
        "cancelledBeforeStart" in response &&
        response.cancelledBeforeStart === true
      ) {
        await store.cancelBeforeStart(row.id);
        continue;
      }
      if (
        !response ||
        typeof response !== "object" ||
        !("ok" in response) ||
        response.ok !== true
      )
        throw new Error("runner_report_unacknowledged");
      await store.acknowledge(row.id, row.seq);
    }
  }
  return {
    async sync(accepting = true) {
      if (syncing) return;
      syncing = true;
      try {
        await sendPending();
        const response = parseJobs(await transport("poll"), !!runProfile);
        for (const job of response) {
          const existing = await store.state(job.id);
          if (existing) {
            if (job.cancelRequested && existing.status === "running") {
              const worker = working.get(job.id);
              if (worker) {
                worker.cancelled = true;
                worker.controller.abort();
              } else {
                await store.advance(
                  "cancelled",
                  Number(existing.percent),
                  "Cancelled on runner",
                  job.id,
                );
              }
            }
            continue;
          }
          if (
            job.status !== "queued" ||
            !accepting ||
            (await store.activeCount()) >= 2
          )
            continue;
          const message =
            job.operation === operation
              ? "Started validation"
              : "Accepted project build and test";
          await store.accept(
            job.id,
            message,
            job.operation === profile ? job.input : undefined,
          );
        }
        await sendPending();
      } finally {
        syncing = false;
      }
    },
    // The audited worker advances a fixed operation; remote callers cannot submit executable input.
    async record(id: string, status: State, percent: number, output: string) {
      if (
        !jobId.test(id) ||
        !["running", "complete", "interrupted"].includes(status) ||
        !Number.isInteger(percent) ||
        percent < 0 ||
        percent > 100 ||
        output.length > 512
      )
        return false;
      const previous = await store.state(id);
      if (!previous || Number(previous.percent) > percent) return false;
      return store.advance(status, percent, output, id);
    },
    async advanceBundledValidation() {
      for (const row of await store.availableValidation()) {
        // Use only bundled deterministic data. Progress measures completed rows, not elapsed time.
        const first = row.percent * 200;
        const end = first + 2000;
        for (let i = first; i < end; i++) {
          const value: unknown = JSON.parse(
            JSON.stringify({ id: i, category: i % 5 }),
          );
          if (
            !value ||
            typeof value !== "object" ||
            !("id" in value) ||
            value.id !== i
          )
            throw new Error("fixed_validation_failed");
        }
        const percent = row.percent + 10;
        await store.advance(
          percent === 100 ? "complete" : "running",
          percent,
          "Validated " + end + " of 20000 bundled rows",
          row.id,
        );
      }
    },
    advanceProjectProfiles: tickProfiles,
    async stopProjectProfiles() {
      stopped = true;
      for (const worker of working.values()) worker.controller.abort();
      await Promise.all([...working.values()].map(({ task }) => task));
    },
    active: store.activeCount,
    state: store.state,
    close: store.close,
  };
}
