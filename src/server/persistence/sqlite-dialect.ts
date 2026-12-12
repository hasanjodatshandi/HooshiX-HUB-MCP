import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  CompiledQuery,
  SqliteDialect,
  SqliteDriver,
  type DatabaseConnection,
  type SqliteDialectConfig,
} from "kysely";
export function configureDurableWal(db: DatabaseSync, busyTimeoutMs: number) {
  db.exec(
    `PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL`,
  );
}

class ImmediateSqliteDriver extends SqliteDriver {
  override async beginTransaction(connection: DatabaseConnection) {
    // Writers in separate processes must see the latest revision and retry receipt.
    await connection.executeQuery(CompiledQuery.raw("BEGIN IMMEDIATE"));
  }
}

export class NodeSqliteDialect extends SqliteDialect {
  constructor(open: () => DatabaseSync) {
    const config: SqliteDialectConfig = {
      database: async () => {
        const db = open();
        return {
          close: () => db.close(),
          prepare(sql) {
            const statement = db.prepare(sql);
            return {
              reader: statement.columns().length > 0,
              all: (values) => statement.all(...(values as SQLInputValue[])),
              run: (values) => statement.run(...(values as SQLInputValue[])),
              iterate: (values) =>
                statement.iterate(...(values as SQLInputValue[])),
            };
          },
        };
      },
    };
    super(config);
    this.dialectConfig = config;
  }

  private readonly dialectConfig: SqliteDialectConfig;

  override createDriver() {
    return new ImmediateSqliteDriver(this.dialectConfig);
  }
}
