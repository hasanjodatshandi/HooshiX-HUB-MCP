import { accountDataPurged } from "../../server/account-deletion-markers.js";
import type { NativeAuthStore } from "../infrastructure/sqlite-store.js";

export async function finishPurgedAccounts(
  store: NativeAuthStore,
  deviceStatePath: string,
) {
  for (const id of await store.pendingDeletions())
    if (await accountDataPurged(deviceStatePath, id))
      await store.finishDeletion(id);
}
