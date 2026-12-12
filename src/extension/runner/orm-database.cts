import {
  MikroORM,
  NodeSqliteDialect,
  SqliteDriver,
  SqlSchemaGenerator,
  type EntityClass,
} from "@mikro-orm/sql";
import { CompiledQuery, sql } from "kysely";

class RunnerSqliteDialect extends NodeSqliteDialect {
  override createDriver() {
    const driver = super.createDriver();
    // Control commands and the worker can write to the same database.
    driver.beginTransaction = async (connection) => {
      await connection.executeQuery(CompiledQuery.raw("BEGIN IMMEDIATE"));
    };
    return driver;
  }
}

export async function openRunnerDatabase(
  dbName: string,
  entities: EntityClass<object>[],
) {
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName,
    driverOptions: new RunnerSqliteDialect(dbName),
    ensureDatabase: false,
    entities,
  });
  try {
    const db = orm.em.getKysely();
    await sql`PRAGMA busy_timeout=1000`.execute(db);
    await sql`PRAGMA journal_mode=WAL`.execute(db);
    await sql`PRAGMA synchronous=FULL`.execute(db);
    await orm.em.fork().transactional(async (em) => {
      const transaction = em.getKysely();
      const existing = new Set(
        (await transaction.introspection.getTables()).map(({ name }) => name),
      );
      const schema = new SqlSchemaGenerator(em).getTargetSchema();
      const helper = em.getPlatform().getSchemaHelper();
      if (!helper) throw new Error("SQLite schema helper is unavailable");
      for (const table of schema.getTables()) {
        if (existing.has(table.name)) continue;
        for (const statement of helper.createTable(table))
          await sql.raw(statement).execute(transaction);
      }
    });
    return orm;
  } catch (error) {
    await orm.close();
    throw error;
  }
}
