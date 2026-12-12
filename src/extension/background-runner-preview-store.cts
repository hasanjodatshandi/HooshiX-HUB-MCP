import { createRunnerPreview } from "./runner/preview.cjs";
import { openSqliteRunnerPreview } from "./runner/sqlite-preview.cjs";

export async function openBackgroundRunnerPreview(dbPath: string) {
  return createRunnerPreview(await openSqliteRunnerPreview(dbPath));
}
