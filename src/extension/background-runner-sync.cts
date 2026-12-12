import type { RunProfile, Transport } from "./runner/protocol.cjs";
import { openLocalRunnerStore } from "./runner/sqlite-store.cjs";
import { createRunnerSync } from "./runner/sync.cjs";

export { secureRunnerTransport } from "./runner/transport.cjs";

export async function openRunnerSync(
  file: string,
  transport: Transport,
  runProfile?: RunProfile,
) {
  return createRunnerSync(
    await openLocalRunnerStore(file),
    transport,
    runProfile,
  );
}
