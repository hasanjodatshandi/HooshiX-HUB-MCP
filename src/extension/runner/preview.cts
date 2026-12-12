import { randomUUID } from "node:crypto";

export type PreviewJob = {
  id: ReturnType<typeof randomUUID>;
  status: "queued" | "running" | "complete" | "interrupted";
  progress: number;
  starts: number;
  output: string | null;
};

export type PreviewRepository = {
  enabled(): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<void>;
  getJob(owner: string, id: string): Promise<PreviewJob | undefined>;
  findRequest(
    owner: string,
    requestId: string,
  ): Promise<PreviewJob | undefined>;
  countJobs(): Promise<number>;
  insertJob(
    owner: string,
    requestId: string,
    id: PreviewJob["id"],
  ): Promise<void>;
  countRunning(): Promise<number>;
  advanceRunning(): Promise<void>;
  startQueued(limit: number): Promise<void>;
  recover(): Promise<void>;
};

export type PreviewStore = PreviewRepository & {
  write<T>(action: (repository: PreviewRepository) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const limit = 2;
const capacity = 40;

export function createRunnerPreview(store: PreviewStore) {
  return {
    enabled: store.enabled,
    setEnabled: store.setEnabled,
    async submit(
      owner: string,
      requestId: string,
    ): Promise<PreviewJob | undefined> {
      if (!/^[\w.-]{1,100}$/.test(requestId) || !owner || owner.length > 256)
        return;
      return store.write(async (transaction) => {
        const previous = await transaction.findRequest(owner, requestId);
        if (previous) return previous;
        if (
          !(await transaction.enabled()) ||
          (await transaction.countJobs()) >= capacity
        )
          return;
        const id = randomUUID();
        await transaction.insertJob(owner, requestId, id);
        return transaction.getJob(owner, id);
      });
    },
    get: store.getJob,
    recover: store.recover,
    tick() {
      return store.write(async (transaction) => {
        await transaction.advanceRunning();
        const accepting = await transaction.enabled();
        if (accepting)
          await transaction.startQueued(
            Math.max(0, limit - (await transaction.countRunning())),
          );
        return { accepting, active: await transaction.countRunning() };
      });
    },
    close: store.close,
  };
}
