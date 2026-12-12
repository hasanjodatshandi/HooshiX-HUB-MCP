import type { EntityManager } from "@mikro-orm/sql";
import { expressionBuilder, sql } from "kysely";
import { createMissingTables } from "../../../persistence/schema.js";

const applicationId = 1213427794;
const schemaVersion = 4;
type MigrationTables = {
  pragma_user_version: { user_version: number };
  pragma_application_id: { application_id: number };
  sqlite_schema: { name: string };
  projects: { created_at: number; updated_at: number };
  project_workspaces: { mode: string };
};

export async function migrateProjects(em: EntityManager) {
  const db = em.getKysely<MigrationTables>();
  const { user_version: version } = await db
    .selectFrom("pragma_user_version")
    .selectAll()
    .executeTakeFirstOrThrow();
  const { application_id: appId } = await db
    .selectFrom("pragma_application_id")
    .selectAll()
    .executeTakeFirstOrThrow();
  if (version === 0) {
    if (appId !== applicationId) {
      if (
        appId !== 0 ||
        (await db
          .selectFrom("sqlite_schema")
          .select("name")
          .limit(1)
          .executeTakeFirst())
      )
        throw new Error("Unrecognized project database schema");
      await sql`PRAGMA application_id = ${sql.lit(applicationId)}`.execute(db);
    }
  } else if (
    version < 1 ||
    version > schemaVersion ||
    appId !== applicationId
  ) {
    throw new Error("Unrecognized project database schema");
  }

  if (version === 1 || version === 3) {
    const table = version === 1 ? "projects" : "project_workspaces";
    const columnName = version === 1 ? "updated_at" : "mode";
    const metadata = (await db.introspection.getTables()).find(
      ({ name }) => name === table,
    );
    if (!metadata?.columns.some(({ name }) => name === columnName)) {
      if (version === 1) {
        await db.schema
          .alterTable("projects")
          .addColumn("updated_at", "integer", (column) =>
            column.notNull().defaultTo(0),
          )
          .execute();
        await db
          .updateTable("projects")
          .set(({ ref }) => ({ updated_at: ref("created_at") }))
          .execute();
      } else {
        const eb = expressionBuilder<MigrationTables, "project_workspaces">();
        await db.schema
          .alterTable("project_workspaces")
          .addColumn("mode", "text", (column) =>
            column
              .notNull()
              .defaultTo("plan")
              .check(
                eb("mode", "in", [
                  sql.lit("plan"),
                  sql.lit("design"),
                  sql.lit("execute"),
                ]),
              ),
          )
          .execute();
      }
    }
  }

  await createMissingTables(em);
  if (version !== schemaVersion)
    await sql`PRAGMA user_version = ${sql.lit(schemaVersion)}`.execute(db);
}
