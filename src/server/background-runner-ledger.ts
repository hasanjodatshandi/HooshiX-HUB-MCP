import { createRunnerLedger } from "./runner/application/ledger.js";
import { openSqliteRunnerLedger } from "./runner/infrastructure/sqlite-ledger.js";

export async function openRunnerLedger(
  path: string,
  activeDevice?: Parameters<typeof createRunnerLedger>[1],
  allowProject?: Parameters<typeof createRunnerLedger>[2],
) {
  return createRunnerLedger(
    await openSqliteRunnerLedger(path),
    activeDevice,
    allowProject,
  );
}
