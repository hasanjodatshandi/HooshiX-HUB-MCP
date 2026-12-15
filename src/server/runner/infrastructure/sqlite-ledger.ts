import { DatabaseSync } from "node:sqlite";
import { MikroORM, SqliteDriver, type EntityManager } from "@mikro-orm/sql";
import type { RunnerRepository, RunnerStore } from "../application/ledger.js";
import type { RunnerJob, RunnerStatus } from "../domain.js";
import {
  configureDurableWal,
  NodeSqliteDialect,
} from "../../persistence/sqlite-dialect.js";
import { createMissingTables } from "../../persistence/schema.js";
import {
  RunnerCancellationEntity,
  RunnerCredentialEntity,
  RunnerJobEntity,
  RunnerProjectEntity,
  RunnerReportEntity,
  runnerEntities,
} from "./entities.js";

type LedgerDatabase = {
  runner_jobs: RunnerJob & { rowid: number; account: string; device: string };
  runner_project_jobs: { id: string; project: string; grant_id: string };
  runner_job_reports: { id: string };
  runner_cancellations: { id: string };
};
const jobData = ({
  id,
  status,
  seq,
  percent,
  output,
}: RunnerJobEntity): RunnerJob => ({
  id,
  status,
  seq,
  percent: percent ?? null,
  output: output ?? null,
});

export async function openSqliteRunnerLedger(
  path: string,
  recover = true,
): Promise<RunnerStore> {
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName: path,
    driverOptions: new NodeSqliteDialect(() => {
      const db = new DatabaseSync(path);
      try {
        configureDurableWal(db, 1000);
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    }),
    ensureDatabase: false,
    entities: runnerEntities,
  });
  try {
    await orm.em.fork().transactional(async (em) => {
      await createMissingTables(em);
      if (!recover) return;
      const db = em.getKysely<LedgerDatabase>();
      await db
        .updateTable("runner_jobs")
        .set({ status: "interrupted", output: "Legacy workload retired" })
        .where("status", "in", ["queued", "running"])
        .where(
          "id",
          "not in",
          db.selectFrom("runner_project_jobs").select("id"),
        )
        .execute();
    });
    return {
      ...repository(orm.em.fork({ disableContextResolution: true })),
      write: (action) =>
        orm.em
          .fork()
          .transactional((transaction) => action(repository(transaction))),
      close: () => orm.close(),
    };
  } catch (error) {
    await orm.close();
    throw error;
  }
}

function repository(em: EntityManager): RunnerRepository {
  const manager = () => (em.isInTransaction() ? em : em.fork());
  return {
    async findCredential(hash) {
      const row = await manager().findOne(
        RunnerCredentialEntity,
        { hash },
        { fields: ["account", "device"] },
      );
      return row ? { account: row.account, device: row.device } : undefined;
    },
    async saveCredential(account, device, hash) {
      const save = async (transaction: EntityManager) => {
        const prior = await transaction.findOne(RunnerCredentialEntity, {
          device,
        });
        if (prior && prior.account !== account) return false;
        if (prior) {
          await transaction.nativeUpdate(
            RunnerCredentialEntity,
            { device, account },
            { hash },
          );
        } else {
          await transaction.insert(RunnerCredentialEntity, {
            account,
            device,
            hash,
          });
        }
        return true;
      };
      return em.isInTransaction() ? save(em) : manager().transactional(save);
    },
    async revokeCredential(account, device) {
      return (
        (await manager().nativeDelete(RunnerCredentialEntity, {
          account,
          device,
        })) === 1
      );
    },
    async hasCredential(account, device) {
      return (
        (await manager().count(RunnerCredentialEntity, { account, device })) > 0
      );
    },
    async findRequest(account, request) {
      const row = await manager().findOne(
        RunnerJobEntity,
        { account, request },
        { fields: ["id", "device"] },
      );
      return row ? { id: row.id, device: row.device } : undefined;
    },
    async findProject(id) {
      const row = await manager().findOne(RunnerProjectEntity, { id });
      return row
        ? { projectId: row.projectId, folderGrantId: row.folderGrantId }
        : undefined;
    },
    countJobs(account) {
      return manager().count(RunnerJobEntity, { account });
    },
    async insertJob(account, device, id, request, input) {
      await manager().insert(RunnerJobEntity, {
        id,
        device,
        account,
        request,
        status: "queued",
        seq: 0,
        percent: null,
        output: null,
      });
      if (input) await manager().insert(RunnerProjectEntity, { id, ...input });
    },
    async getJob(account, id) {
      const row = await manager().findOne(RunnerJobEntity, { account, id });
      return row ? jobData(row) : undefined;
    },
    async getDeviceJob({ account, device }, id) {
      const row = await manager().findOne(RunnerJobEntity, {
        account,
        device,
        id,
      });
      return row ? jobData(row) : undefined;
    },
    listJobs(account, limit, beforeJobId, device) {
      const db = manager().getKysely<LedgerDatabase>();
      const page = db
        .selectFrom("runner_jobs as job")
        .leftJoin("runner_project_jobs as project", "project.id", "job.id")
        .select(["job.id", "job.status", "job.percent", "project.project"])
        .where("job.account", "=", account)
        .$if(device !== undefined, (query) =>
          query.where("job.device", "=", device!),
        )
        .orderBy("job.rowid", "desc")
        .limit(limit);
      return (
        beforeJobId
          ? page.where(
              "job.rowid",
              "<",
              db
                .selectFrom("runner_jobs")
                .select("rowid")
                .where("account", "=", account)
                .where("id", "=", beforeJobId),
            )
          : page
      ).execute();
    },
    async listReports(account, id, limit) {
      const reader = manager();
      if (!(await reader.count(RunnerJobEntity, { account, id }))) return [];
      const reports = await reader.find(
        RunnerReportEntity,
        { id },
        { orderBy: { seq: "desc" }, limit },
      );
      return reports.map(({ status, seq, percent, output }) => ({
        status,
        seq,
        percent: percent ?? null,
        output: output ?? null,
      }));
    },
    async listPending({ account, device }, withProfile) {
      if (!withProfile) return [];
      const db = manager().getKysely<LedgerDatabase>();
      const query = db
        .selectFrom("runner_jobs as job")
        .innerJoin("runner_project_jobs as project", "project.id", "job.id")
        .select(["job.id", "job.status", "project.project", "project.grant_id"])
        .where("job.device", "=", device)
        .where("job.account", "=", account)
        .where("job.status", "in", [
          "queued",
          "running",
        ] satisfies RunnerStatus[])
        .orderBy("job.rowid")
        .limit(8);
      const rows = await query.execute();
      return rows.map(({ id, status, project, grant_id }) => ({
        id,
        status,
        input: { projectId: project, folderGrantId: grant_id },
      }));
    },
    async removeFinished(account, id, device) {
      const em = manager();
      if (
        (await em.nativeDelete(RunnerJobEntity, {
          account,
          id,
          ...(device !== undefined ? { device } : {}),
          status: { $in: ["complete", "failed", "interrupted", "cancelled"] },
        })) !== 1
      )
        return false;
      await em.nativeDelete(RunnerReportEntity, { id });
      await em.nativeDelete(RunnerProjectEntity, { id });
      await em.nativeDelete(RunnerCancellationEntity, { id });
      return true;
    },
    async purgeAccount(account) {
      const em = manager();
      const db = em.getKysely<LedgerDatabase>();
      const owned = db
        .selectFrom("runner_jobs")
        .select("id")
        .where("account", "=", account);
      for (const table of [
        "runner_job_reports",
        "runner_cancellations",
        "runner_project_jobs",
      ] as const)
        await db.deleteFrom(table).where("id", "in", owned).execute();
      await em.nativeDelete(RunnerJobEntity, { account });
      await em.nativeDelete(RunnerCredentialEntity, { account });
    },
    async cancelQueued(account, id) {
      await manager().nativeUpdate(
        RunnerJobEntity,
        { account, id, status: "queued" },
        {
          status: "cancelled",
          output: "Cancelled before start",
        },
      );
    },
    async requestCancellation(id) {
      await manager().upsert(
        RunnerCancellationEntity,
        { id },
        { onConflictAction: "ignore" },
      );
    },
    async isCancellationRequested(id) {
      return (await manager().count(RunnerCancellationEntity, { id })) > 0;
    },
    async wasCancelledBeforeStart({ account, device }, id) {
      return (
        (await manager().count(RunnerJobEntity, {
          account,
          device,
          id,
          status: "cancelled",
          seq: 0,
        })) > 0
      );
    },
    async saveReport(
      { account, device },
      id,
      previousSequence,
      data,
      retention,
    ) {
      const transaction = manager();
      if (
        (await transaction.nativeUpdate(
          RunnerJobEntity,
          { account, device, id, seq: previousSequence },
          data,
        )) !== 1
      )
        return false;
      await transaction.insert(RunnerReportEntity, { ...data, id });
      const boundary = (
        await transaction.find(
          RunnerReportEntity,
          { id },
          {
            fields: ["seq"],
            orderBy: { seq: "desc" },
            offset: retention - 1,
            limit: 1,
          },
        )
      )[0];
      if (boundary)
        await transaction.nativeDelete(RunnerReportEntity, {
          id,
          seq: { $lt: boundary.seq },
        });
      return true;
    },
  };
}
