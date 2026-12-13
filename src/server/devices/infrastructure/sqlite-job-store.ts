import { constants, closeSync, lstatSync, openSync, fstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MikroORM, SqliteDriver } from "@mikro-orm/sql";
import { createMissingTables } from "../../persistence/schema.js";
import {
  configureDurableWal,
  NodeSqliteDialect,
} from "../../persistence/sqlite-dialect.js";
import type { DeviceJobStore } from "../jobs.js";
import { DeviceJobEntity } from "./job-entity.js";
import { createJobJournal } from "./job-journal.js";

function openPrivateDatabase(path: string) {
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
    configureDurableWal(db, 100);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openDeviceJobStore(
  path: string,
  now = Date.now,
): Promise<DeviceJobStore> {
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName: path,
    driverOptions: new NodeSqliteDialect(() => openPrivateDatabase(path)),
    entities: [DeviceJobEntity],
    ensureDatabase: false,
  });
  try {
    await orm.em.fork().transactional(async (em) => {
      await createMissingTables(em);
      const db = em.getKysely();
      const table = (await db.introspection.getTables()).find(
        ({ name }) => name === "device_jobs",
      );
      if (!table?.columns.some(({ name }) => name === "device"))
        await db.schema
          .alterTable("device_jobs")
          .addColumn("device", "text")
          .execute();
    });
    const journal = createJobJournal(orm.em, now);
    await journal.recover();
    return { ...journal, close: () => orm.close() };
  } catch (error) {
    await orm.close();
    throw error;
  }
}
