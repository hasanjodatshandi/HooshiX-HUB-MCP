import type { EntityManager } from "@mikro-orm/sql";
import type { PreviewRepository, PreviewStore } from "./preview.cjs";
import { PreviewControlEntity, PreviewJobEntity } from "./entities.cjs";
import { openRunnerDatabase } from "./orm-database.cjs";

type PreviewTables = {
  preview_jobs: { rowid: number; id: string; status: string };
};

export async function openSqliteRunnerPreview(
  dbPath: string,
): Promise<PreviewStore> {
  const orm = await openRunnerDatabase(dbPath, [
    PreviewControlEntity,
    PreviewJobEntity,
  ]);
  try {
    await orm.em
      .fork()
      .upsert(
        PreviewControlEntity,
        { id: 1, enabled: 0 },
        { onConflictAction: "ignore" },
      );
    return {
      ...repository(orm.em),
      write: (work) =>
        orm.em.fork().transactional((em) => work(repository(em))),
      close: () => orm.close(),
    };
  } catch (error) {
    await orm.close();
    throw error;
  }
}

function repository(em: EntityManager): PreviewRepository {
  const manager = () => (em.isInTransaction() ? em : em.fork());
  const map = (job: PreviewJobEntity | null) =>
    job && {
      id: job.id,
      status: job.status,
      progress: job.progress,
      starts: job.starts,
      output: job.output ?? null,
    };
  return {
    async enabled() {
      return (
        (await manager().findOne(PreviewControlEntity, { id: 1 }))?.enabled ===
        1
      );
    },
    async setEnabled(value) {
      await manager().nativeUpdate(
        PreviewControlEntity,
        { id: 1 },
        { enabled: Number(value) },
      );
    },
    async getJob(owner, id) {
      return (
        map(
          await manager().findOne(PreviewJobEntity, {
            owner,
            id: id as PreviewJobEntity["id"],
          }),
        ) ?? undefined
      );
    },
    async findRequest(owner, requestId) {
      return (
        map(await manager().findOne(PreviewJobEntity, { owner, requestId })) ??
        undefined
      );
    },
    countJobs: () => manager().count(PreviewJobEntity),
    async insertJob(owner, requestId, id) {
      await manager().insert(PreviewJobEntity, {
        id,
        owner,
        requestId,
        status: "queued",
        progress: 0,
        starts: 0,
        output: null,
      });
    },
    countRunning: () =>
      manager().count(PreviewJobEntity, { status: "running" }),
    async advanceRunning() {
      const current = manager();
      for (const job of await current.find(PreviewJobEntity, {
        status: "running",
      })) {
        job.progress += 10;
        if (job.progress >= 100) job.status = "complete";
        job.output =
          job.status === "complete" ? "Sample complete" : "Sample progress";
      }
      await current.flush();
    },
    async startQueued(limit) {
      const current = manager();
      const queued = await current
        .getKysely<PreviewTables>()
        .selectFrom("preview_jobs")
        .select("id")
        .where("status", "=", "queued")
        .orderBy("rowid")
        .limit(limit)
        .execute();
      for (const job of await current.find(PreviewJobEntity, {
        id: { $in: queued.map(({ id }) => id as PreviewJobEntity["id"]) },
      })) {
        job.status = "running";
        job.starts++;
        job.output = "Sample started";
      }
      await current.flush();
    },
    async recover() {
      await manager().nativeUpdate(
        PreviewJobEntity,
        { status: "running" },
        {
          status: "interrupted",
          output: "Runner restarted; sample not replayed",
        },
      );
    },
  };
}
