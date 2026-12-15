import { finishedJobStatus } from "../jobs.js";
import type { EntityManager } from "@mikro-orm/sql";
import type { DeviceJobResult, DeviceJobStore } from "../jobs.js";
import { DeviceJobEntity } from "./job-entity.js";

const retentionMs = 60 * 60 * 1_000;
const unfinished = { $in: ["queued", "running"] } as const;

export function createJobJournal(
  em: EntityManager,
  now: () => number,
): Omit<DeviceJobStore, "close"> & {
  recover(): Promise<void>;
} {
  return {
    async recover() {
      // A stopped process may have dispatched the job before losing its result.
      await em.fork().nativeUpdate(
        DeviceJobEntity,
        { status: unfinished },
        {
          status: "interrupted",
          result: null,
          expiresAt: now() + retentionMs,
        },
      );
    },
    async add(id, account, operation, background, timeoutMs, device) {
      const input = JSON.stringify(operation.journalInput ?? operation.input);
      if (Buffer.byteLength(input) > 8192) return false;
      return em.fork().transactional(async (transaction) => {
        if ((await transaction.count(DeviceJobEntity)) >= 30_000) {
          await transaction.nativeDelete(DeviceJobEntity, {
            expiresAt: { $lte: now() },
          });
          if ((await transaction.count(DeviceJobEntity)) >= 30_000)
            return false;
        }
        await transaction.insert(DeviceJobEntity, {
          id,
          account,
          device: device ?? null,
          operation: operation.name,
          input,
          background: Number(background),
          status: "queued",
          result: null,
          expiresAt: now() + timeoutMs + retentionMs,
        });
        return true;
      });
    },
    async dispatch(id) {
      return (
        (await em
          .fork()
          .nativeUpdate(
            DeviceJobEntity,
            { id, status: "queued" },
            { status: "running" },
          )) === 1
      );
    },
    async finish(id, result, background, operation) {
      const encoded = background ? JSON.stringify(result) : null;
      if (encoded !== null && Buffer.byteLength(encoded) > 32 * 1024 * 1024)
        return false;
      return (
        (await em.fork().nativeUpdate(
          DeviceJobEntity,
          { id, status: unfinished },
          {
            status: finishedJobStatus(operation, result),
            result: encoded,
            expiresAt: now() + retentionMs,
          },
        )) === 1
      );
    },
    async result(account, id) {
      const row = await em.fork().findOne(
        DeviceJobEntity,
        {
          account,
          id,
          background: 1,
          expiresAt: { $gt: now() },
        },
        { fields: ["operation", "status", "result"] },
      );
      if (!row) return undefined;
      const { operation, status, result } = row;
      if (status === "interrupted")
        return {
          operation,
          status: "failed",
          result: { error: "job_interrupted" },
        };
      if (status === "queued" || status === "running")
        return { operation, status };
      return {
        operation,
        status,
        result: JSON.parse(result ?? "{}") as DeviceJobResult,
      };
    },
    async ready(account) {
      const rows = await em.fork().find(
        DeviceJobEntity,
        {
          account,
          background: 1,
          expiresAt: { $gt: now() },
          status: { $in: ["complete", "failed", "interrupted"] },
        },
        {
          fields: ["id", "operation", "status"],
          orderBy: { expiresAt: "desc", id: "asc" },
        },
      );
      return rows.map(({ id, operation, status }) => ({
        jobId: id,
        operation,
        status: status === "interrupted" ? "failed" : status,
      }));
    },
    async listBackground(account, before, device) {
      const rows = await em.fork().find(
        DeviceJobEntity,
        {
          account,
          background: 1,
          expiresAt: { $gt: now() },
          ...(device !== undefined ? { device } : {}),
          ...(before ? { id: { $gt: before } } : {}),
        },
        {
          fields: ["id", "operation", "status"],
          orderBy: { id: "asc" },
          limit: 26,
        },
      );
      return rows.map(({ id, operation, status }) => ({
        jobId: id,
        operation,
        status: status === "interrupted" ? "failed" : status,
      }));
    },
    async removeFinished(account, id, device) {
      return (
        (await em.fork().nativeDelete(DeviceJobEntity, {
          account,
          id,
          ...(device !== undefined ? { device } : {}),
          background: 1,
          status: { $in: ["complete", "failed", "interrupted"] },
        })) === 1
      );
    },
    async prune() {
      await em
        .fork()
        .nativeDelete(DeviceJobEntity, { expiresAt: { $lte: now() } });
    },
    async purgeAccount(account) {
      await em.fork().nativeDelete(DeviceJobEntity, { account });
    },
  };
}
