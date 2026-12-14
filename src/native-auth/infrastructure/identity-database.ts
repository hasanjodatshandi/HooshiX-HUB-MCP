import { mkdirSync, lstatSync, closeSync, openSync, constants } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MikroORM, SqliteDriver, SqlSchemaGenerator } from "@mikro-orm/sql";
import { sql, type Kysely } from "kysely";
import {
  NodeSqliteDialect,
  configureDurableWal,
} from "../../server/persistence/sqlite-dialect.js";
import { identityEntities, type IdentityTables } from "./identity-entities.js";
export function identityDatabasePath(directory: string, create = false) {
  const dir = resolve(directory);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid?.() ||
    (parent.mode & 0o077) !== 0
  )
    throw new Error("Identity data directory must be private");
  const file = join(dir, "identity.sqlite");
  function check(path: string, optional = false) {
    try {
      const stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.uid !== parent.uid ||
        stat.nlink !== 1 ||
        (stat.mode & 0o077) !== 0
      )
        throw new Error("Identity database files must be private");
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  check(file, create);
  for (const suffix of ["-wal", "-shm", "-journal"]) check(file + suffix, true);
  if (create)
    closeSync(
      openSync(
        file,
        constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600,
      ),
    );
  check(file);
  return file;
}
type IdentityDatabase = {
  db: Kysely<IdentityTables>;
  transaction<T>(fn: (q: Kysely<IdentityTables>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
export async function openIdentityDatabase(
  directory: string,
): Promise<IdentityDatabase> {
  const path = identityDatabasePath(directory, true);
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName: path,
    driverOptions: new NodeSqliteDialect(() => {
      const db = new DatabaseSync(path);
      configureDurableWal(db, 5000);
      return db;
    }),
    entities: [...identityEntities],
    ensureDatabase: false,
  });
  try {
    await orm.em.fork().transactional(async (em) => {
      const db = em.getKysely() as unknown as Kysely<IdentityTables>;
      const existing = new Set(
        (await db.introspection.getTables()).map((t) => t.name),
      );
      const schema = new SqlSchemaGenerator(em).getTargetSchema();
      const helper = em.getPlatform().getSchemaHelper();
      if (!helper) throw new Error("SQLite schema helper unavailable");
      for (const table of schema.getTables()) {
        if (existing.has(table.name)) continue;
        for (const statement of helper.createTable(table))
          await sql.raw(statement).execute(db);
      }
    });
    return {
      db: orm.em.getKysely() as unknown as Kysely<IdentityTables>,
      transaction: <T>(fn: (q: Kysely<IdentityTables>) => Promise<T>) =>
        orm.em
          .fork()
          .transactional((em) =>
            fn(em.getKysely() as unknown as Kysely<IdentityTables>),
          ),
      close: () => orm.close(),
    };
  } catch (error) {
    await orm.close();
    throw error;
  }
}
