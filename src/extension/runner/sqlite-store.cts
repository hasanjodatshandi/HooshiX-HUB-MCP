import type { EntityManager } from "@mikro-orm/sql";
import type { NodeTask, Update } from "./protocol.cjs";
import type { LocalRunnerStore } from "./sync.cjs";
import {
  RunnerLocalEntity,
  RunnerOutboxEntity,
  RunnerProfileEntity,
} from "./entities.cjs";
import { openRunnerDatabase } from "./orm-database.cjs";

type RunnerTables = {
  runner_local: Update & { rowid: number; ack: number };
  runner_outbox: Update & { rowid: number };
  runner_local_profiles: {
    id: string;
    project: string;
    grant_id: string;
    started: number;
  };
};
const fields = ["id", "status", "seq", "percent", "output"] as const;

export async function openLocalRunnerStore(
  file: string,
): Promise<LocalRunnerStore> {
  const orm = await openRunnerDatabase(file, [
    RunnerLocalEntity,
    RunnerOutboxEntity,
    RunnerProfileEntity,
  ]);
  const write = <T,>(action: (em: EntityManager) => Promise<T>) =>
    orm.em.fork().transactional(action);
  try {
    await write(async (em) => {
      const db = em.getKysely<RunnerTables>();
      const profiles = db.selectFrom("runner_local_profiles").select("id");
      await db
        .updateTable("runner_local")
        .set({ status: "interrupted", output: "Legacy workload retired" })
        .where("status", "=", "running")
        .where("id", "not in", profiles)
        .execute();
      await db
        .deleteFrom("runner_outbox")
        .where("id", "not in", profiles)
        .execute();
    });
  } catch (error) {
    await orm.close();
    throw error;
  }
  const queueReport = (
    em: EntityManager,
    { id, status, seq, percent, output }: Update,
  ) => em.insert(RunnerOutboxEntity, { id, status, seq, percent, output });
  return {
    async state(id) {
      const row = await orm.em.fork().findOne(RunnerLocalEntity, { id });
      if (!row) return undefined;
      const { status, seq, percent, output, ack } = row;
      return { id, status, seq, percent, output, ack };
    },
    activeCount: () =>
      orm.em.fork().count(RunnerLocalEntity, { status: "running" }),
    pendingReports: () =>
      orm.em
        .getKysely<RunnerTables>()
        .selectFrom("runner_outbox")
        .select(fields)
        .orderBy("rowid")
        .limit(32)
        .execute(),
    acknowledge(id, seq) {
      return write(async (em) => {
        await em.nativeUpdate(
          RunnerLocalEntity,
          { id, ack: { $lt: seq } },
          { ack: seq },
        );
        await em.nativeDelete(RunnerOutboxEntity, { id, seq });
      });
    },
    cancelBeforeStart(id) {
      return write(async (em) => {
        if (
          (await em.nativeUpdate(
            RunnerLocalEntity,
            { id, ack: 0 },
            {
              status: "cancelled",
              output: "Cancelled before start",
            },
          )) === 1
        )
          await em.nativeDelete(RunnerOutboxEntity, { id });
      });
    },
    accept(id, output, input) {
      return write(async (em) => {
        if (await em.findOne(RunnerLocalEntity, { id })) return;
        const row = {
          id,
          output,
          status: "running" as const,
          seq: 1,
          percent: 0,
        };
        await em.insert(RunnerLocalEntity, { ...row, ack: 0 });
        if (input)
          await em.insert(RunnerProfileEntity, { id, ...input, started: 0 });
        await queueReport(em, row);
      });
    },
    advance(status, percent, output, id) {
      return write(async (em) => {
        const row = await em.findOne(RunnerLocalEntity, {
          id,
          status: "running",
        });
        if (!row) return false;
        const progress = { id, status, seq: row.seq + 1, percent, output };
        await em.nativeUpdate(RunnerLocalEntity, { id }, progress);
        await queueReport(em, progress);
        return true;
      });
    },
    async pendingProfiles() {
      const rows = await orm.em
        .getKysely<RunnerTables>()
        .selectFrom("runner_local_profiles as profile")
        .innerJoin("runner_local as local", "local.id", "profile.id")
        .where("local.status", "=", "running")
        .where("local.ack", ">=", 1)
        .select([
          "profile.id",
          "profile.project as projectId",
          "profile.grant_id as folderGrantId",
          "profile.started",
        ])
        .orderBy("local.rowid")
        .limit(2)
        .execute();
      return rows.map(
        ({ started, ...row }): NodeTask & { id: string; started: boolean } => ({
          ...row,
          started: started !== 0,
        }),
      );
    },
    async markProfileStarted(id) {
      return (
        (await orm.em
          .fork()
          .nativeUpdate(
            RunnerProfileEntity,
            { id, started: 0 },
            { started: 1 },
          )) === 1
      );
    },
    close: () => orm.close(),
  };
}
