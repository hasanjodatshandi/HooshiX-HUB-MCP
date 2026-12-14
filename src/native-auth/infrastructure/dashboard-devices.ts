import { isAccountId } from "../../server/account-access.js";
import { openDeviceStore } from "../../server/device-store.js";
import type { Account } from "../domain/accounts.js";

export type DashboardDevice = Readonly<{ name: string | null }>;

/** Open a fresh validated snapshot without initializing or writing hub state. */
export function readOwnedDashboardDevices(
  deviceStatePath: string | undefined,
  authenticatedAccount: Pick<Account, "id">,
  generation = 0,
): DashboardDevice[] {
  if (!isAccountId(authenticatedAccount.id))
    throw new Error("Invalid authenticated device owner");
  if (deviceStatePath === undefined) return [];

  // The shared store validates all rows. The session, not the request, selects the owner.
  return openDeviceStore(deviceStatePath, [], { isAccountActive: isAccountId })
    .entries()
    .filter(
      ([owner, , , registration]) =>
        owner === authenticatedAccount.id &&
        (registration?.generation ?? 0) === generation,
    )
    .map(([, , name]) => ({ name: name ?? null }));
}
