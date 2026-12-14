import { DatabaseSync } from "node:sqlite";
import { Kysely } from "kysely";
import { NodeSqliteDialect } from "../../server/persistence/sqlite-dialect.js";
import { identityDatabasePath } from "./identity-database.js";
import type { IdentityTables } from "./identity-entities.js";
export function openNativeAccountPolicy(dir: string) {
  const db = new DatabaseSync(identityDatabasePath(dir), { readOnly: true });
  // The existing Hub admission callback is synchronous. Compile with the same
  // typed Kysely dialect, then execute that prepared read on a read-only handle.
  const builder = new Kysely<IdentityTables>({
    dialect: new NodeSqliteDialect(() => {
      throw new Error("Policy connection is compile-only");
    }),
  });
  const compiled = builder
    .selectFrom("accounts")
    .select(["active", "permissions"])
    .where("id", "=", "")
    .compile();
  const query = db.prepare(compiled.sql);
  const permitted = (id: string): readonly string[] => {
    const r = query.get(id);
    if (!r || Number(r.active) !== 1 || typeof r.permissions !== "string")
      return [];
    const allowed: unknown = JSON.parse(r.permissions);
    return Array.isArray(allowed) && allowed.every((x) => typeof x === "string")
      ? allowed
      : [];
  };
  return {
    active: (id: string) => Number(query.get(id)?.active) === 1,
    permits: (id: string, scope: string) => permitted(id).includes(scope),
    filter: (id: string, scopes: readonly string[]) => {
      const granted = permitted(id);
      return scopes.filter((x) => granted.includes(x));
    },
    close: () => db.close(),
  };
}
