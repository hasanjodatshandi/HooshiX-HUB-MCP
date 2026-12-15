import {
  accountDataPurged,
  markAccountDataPurged,
  pruneAccountDeletionMarkers,
} from "./account-deletion-markers.js";

export async function sweepAccountDeletions(
  deviceStatePath: string,
  pendingDeletions: () => readonly string[],
  purge: (account: string) => Promise<void>,
) {
  for (const account of pendingDeletions()) {
    try {
      if (await accountDataPurged(deviceStatePath, account)) continue;
      await purge(account);
      await markAccountDataPurged(deviceStatePath, account);
    } catch {
      console.error("Hub account cleanup failed; will retry");
    }
  }
  await pruneAccountDeletionMarkers(
    deviceStatePath,
    new Set(pendingDeletions()),
  );
}

export function pollAccountDeletions(
  sweep: () => Promise<void>,
  service: "Hub" | "Identity",
) {
  let running: Promise<void> | undefined;
  const poll = () => {
    running ??= sweep()
      .catch(() =>
        console.error(service + " account deletion check failed; will retry"),
      )
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(poll, 3000);
  timer.unref();
  poll();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
