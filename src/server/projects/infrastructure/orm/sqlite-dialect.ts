import { DatabaseSync } from "node:sqlite";
import { findMatch } from "../../application/search.js";
import { NodeSqliteDialect } from "../../../persistence/sqlite-dialect.js";
import {
  configureProjectSqlite,
  prepareProjectDatabasePath,
} from "../sqlite/connection.js";

export class ProjectSqliteDialect extends NodeSqliteDialect {
  constructor(path: string) {
    super(() => {
      prepareProjectDatabasePath(path);
      const db = new DatabaseSync(path);
      try {
        configureProjectSqlite(db);
        db.function(
          "hooshix_project_text_matches",
          { deterministic: true },
          (source, a, b, c, d, query) => {
            return (source === "memory" || source === "checkpoint") &&
              typeof a === "string" &&
              typeof b === "string" &&
              typeof c === "string" &&
              typeof d === "string" &&
              typeof query === "string" &&
              findMatch({ source, a, b, c, d }, query)
              ? 1
              : 0;
          },
        );
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
  }
}
