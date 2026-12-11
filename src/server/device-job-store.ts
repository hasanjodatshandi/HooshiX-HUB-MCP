/**
 * Maintains the hub's private SQLite database for device jobs.
 * Records jobs before dispatch, tracks status, and retains background results.
 * On startup, marks unfinished jobs as interrupted instead of replaying them.
 * Device dispatch and execution happen outside this module.
 */
import { constants, closeSync, lstatSync, openSync, fstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeviceJobResult, DeviceOperation } from "./device-jobs.js";

type State = "queued" | "running" | "complete" | "failed" | "interrupted";
type Row = { operation: string; status: State; result: string | null };
const retention = 60 * 60 * 1_000;

// The directory must already be private; SQLite's WAL and SHM live beside the DB.
export function openDeviceJobStore(path: string, now = Date.now) {
  if (!isAbsolute(path))
    throw new Error("Use an absolute device job database path");
  const uid = process.getuid?.();
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700)
    throw new Error("Device job database directory must be private");
  function checkFile(file: string, required: boolean) {
    try {
      const info = lstatSync(file);
      if (
        !info.isFile() ||
        info.uid !== uid ||
        info.nlink !== 1 ||
        info.mode & 0o077
      )
        throw new Error("Device job database file must be private");
    } catch (error) {
      if (required || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  for (const suffix of ["", "-wal", "-shm"]) checkFile(path + suffix, false);
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile())
      throw new Error("Device job database must be a regular file");
  } finally {
    closeSync(fd);
  }
  checkFile(path, true);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 100;
      CREATE TABLE IF NOT EXISTS device_jobs (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, operation TEXT NOT NULL,
        input TEXT NOT NULL, background INTEGER NOT NULL,
        status TEXT NOT NULL, result TEXT, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS device_jobs_expiry ON device_jobs(expires_at);
      CREATE INDEX IF NOT EXISTS device_jobs_account ON device_jobs(account, background);
    `);
    // After a restart a previous worker might already have executed an in-flight job.
    // Preserve the record, but never replay it automatically.
    db.prepare(
      `UPDATE device_jobs SET status='interrupted', result=NULL, expires_at=?
      WHERE status IN ('queued','running')`,
    ).run(now() + retention);
  } catch (error) {
    db.close();
    throw error;
  }
  const insert = db.prepare(`INSERT INTO device_jobs
    (id,account,operation,input,background,status,expires_at) VALUES (?,?,?,?,?,'queued',?)`);
  const dispatch = db.prepare(
    "UPDATE device_jobs SET status='running' WHERE id=? AND status='queued'",
  );
  const finish = db.prepare(
    "UPDATE device_jobs SET status=?, result=?, expires_at=? WHERE id=? AND status IN ('queued','running')",
  );
  const find = db.prepare(
    "SELECT operation,status,result FROM device_jobs WHERE account=? AND id=? AND background=1 AND expires_at>?",
  );
  const ready = db.prepare(
    "SELECT id AS jobId,operation,status FROM device_jobs WHERE account=? AND background=1 AND status IN ('complete','failed','interrupted') AND expires_at>?",
  );
  const count = db.prepare("SELECT COUNT(*) AS count FROM device_jobs");
  const removeExpired = db.prepare(
    "DELETE FROM device_jobs WHERE expires_at<=?",
  );
  return {
    add(
      id: string,
      account: string,
      operation: DeviceOperation,
      background: boolean,
      timeoutMs: number,
    ) {
      const input = JSON.stringify(operation.journalInput ?? operation.input);
      if (Buffer.byteLength(input) > 8192) return false;
      if (Number(count.get()?.count) >= 30_000) {
        removeExpired.run(now());
        if (Number(count.get()?.count) >= 30_000) return false;
      }
      insert.run(
        id,
        account,
        operation.name,
        input,
        Number(background),
        now() + timeoutMs + retention,
      );
      return true;
    },
    dispatch(id: string) {
      return Number(dispatch.run(id).changes) === 1;
    },
    finish(id: string, result: DeviceJobResult, background: boolean) {
      const encoded = background ? JSON.stringify(result) : null;
      // A terminal command result can be up to 10 MiB of text plus JSON overhead.
      if (encoded !== null && Buffer.byteLength(encoded) > 32 * 1024 * 1024)
        return false;
      return (
        Number(
          finish.run(
            "error" in result ? "failed" : "complete",
            encoded,
            now() + retention,
            id,
          ).changes,
        ) === 1
      );
    },
    result(account: string, id: string) {
      const row = find.get(account, id, now()) as Row | undefined;
      if (!row) return undefined;
      if (row.status === "interrupted")
        return {
          operation: row.operation,
          status: "failed" as const,
          result: { error: "job_interrupted" },
        };
      if (row.status === "queued" || row.status === "running")
        return { operation: row.operation, status: row.status };
      return {
        operation: row.operation,
        status: row.status,
        result: JSON.parse(row.result ?? "{}") as DeviceJobResult,
      };
    },
    ready(account: string) {
      return (
        ready.all(account, now()) as {
          jobId: string;
          operation: string;
          status: State;
        }[]
      ).map((row) => ({
        ...row,
        status: row.status === "interrupted" ? "failed" : row.status,
      }));
    },
    prune() {
      removeExpired.run(now());
    },
    close() {
      db.close();
    },
  };
}

export type DeviceJobStore = ReturnType<typeof openDeviceJobStore>;
