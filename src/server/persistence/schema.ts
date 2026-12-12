import { SqlSchemaGenerator, type EntityManager } from "@mikro-orm/sql";
import { sql } from "kysely";

/** Add missing tables and indexes inside the caller's SQLite transaction. */
export async function createMissingTables(em: EntityManager) {
  const db = em.getKysely();
  const existing = new Set(
    (await db.introspection.getTables()).map(({ name }) => name),
  );
  const schema = new SqlSchemaGenerator(em).getTargetSchema();
  const helper = em.getPlatform().getSchemaHelper();
  if (!helper) throw new Error("SQLite schema helper is unavailable");
  for (const table of schema.getTables()) {
    if (existing.has(table.name)) continue;
    for (const statement of helper.createTable(table))
      await sql.raw(statement).execute(db);
  }
}
