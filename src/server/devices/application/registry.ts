import { randomBytes } from "node:crypto";
import {
  digest,
  type Device,
  type DeviceState,
  type DeviceStore,
} from "../domain.js";

const newToken = () => randomBytes(32).toString("base64url");

const initialCounters = {
  enrolled: 0,
  polls: 0,
  statusCalls: 0,
  heartbeatReady: 0,
  staleHeartbeats: 0,
  offlineReplies: 0,
  unauthorizedPolls: 0,
};
export type HubCounters = typeof initialCounters;

export function createDeviceRegistry(
  accounts: Record<string, string>,
  {
    now,
    heartbeatTtl,
    freshStatusMs,
    isAccountActive,
    deviceStore,
    cancelJobs,
  }: {
    now: () => number;
    heartbeatTtl: number;
    freshStatusMs: number;
    isAccountActive: ((id: string) => boolean) | undefined;
    deviceStore: DeviceStore | undefined;
    cancelJobs: (keyHash: string) => void;
  },
) {
  const members = new Map(
    Object.entries(accounts).map(([id, token]) => [token, id]),
  );
  const ownerIds = new Set(members.values());
  const canAccess = isAccountActive ?? ((id: string) => ownerIds.has(id));
  const statusTokens = new Map(Object.entries(accounts));
  const devices = new Map<string, Device>();
  const byToken = new Map<string, Device>();
  // Restore registered devices, but wait for a fresh heartbeat after restart.
  for (const [account, keyHash] of deviceStore?.entries() ?? []) {
    if (
      (!isAccountActive && !ownerIds.has(account)) ||
      devices.has(account) ||
      byToken.has(keyHash)
    )
      throw new Error("Invalid saved device");
    const device = { account, keyHash, lastSeen: undefined };
    devices.set(account, device);
    byToken.set(keyHash, device);
  }
  const counts = { ...initialCounters };
  const runnerLastSeen = new WeakMap<Device, number>();
  const fresh = (at: number | undefined) =>
    at !== undefined && at + heartbeatTtl > now();
  const interactiveActive = (device: Device) => fresh(device.lastSeen);
  const lastSeen = (device: Device) =>
    Math.max(
      device.lastSeen ?? -Infinity,
      runnerLastSeen.get(device) ?? -Infinity,
    );
  function activeDevice(account: string) {
    const device = devices.get(account);
    return canAccess(account) && device && fresh(lastSeen(device))
      ? device
      : undefined;
  }

  function remove(device: Device) {
    cancelJobs(device.keyHash);
    devices.delete(device.account);
    byToken.delete(device.keyHash);
  }

  // Store the new key fingerprint, replace any existing device for this account, and return the key to the extension.
  function enroll(account: string, requestedKey?: string) {
    const token = requestedKey ?? newToken();
    const keyHash = digest(token);
    const old = devices.get(account);
    deviceStore?.set(account, keyHash);
    if (old) remove(old);
    const device = { account, keyHash, lastSeen: undefined };
    devices.set(account, device);
    byToken.set(keyHash, device);
    counts.enrolled++;
    return { deviceToken: token };
  }

  return {
    activeDevice,
    interactiveActive,
    runnerHeartbeat(device: Device) {
      runnerLastSeen.set(device, now());
    },
    canAccess,
    enroll,
    getForAccount: (account: string) => devices.get(account),
    getByKeyHash: (keyHash: string) => byToken.get(keyHash),
    isCurrent(device: Device) {
      return (
        devices.get(device.account) === device &&
        byToken.get(device.keyHash) === device &&
        canAccess(device.account)
      );
    },
    disconnect(device: Device) {
      deviceStore?.set(device.account, null);
      remove(device);
    },
    heartbeat(device: Device) {
      counts.polls++;
      device.lastSeen = now();
    },
    rejectHeartbeat() {
      counts.unauthorizedPolls++;
    },
    status(bearer: string): DeviceState | undefined {
      // Use the last poll to report this account's device status, not server health.
      // Resolve the account from verified credentials, never from chat input or an arbitrary ID.
      const owner = members.get(bearer);
      if (!owner || !canAccess(owner)) return undefined;
      counts.statusCalls++;
      const device = devices.get(owner);
      if (!device || !fresh(lastSeen(device))) {
        counts.offlineReplies++;
        return "offline";
      }
      // A recent authenticated heartbeat is enough to report the device as ready.
      if (now() - lastSeen(device) <= freshStatusMs) {
        counts.heartbeatReady++;
        return "ready";
      }
      counts.staleHeartbeats++;
      return "unreachable";
    },
    statusCredential(account: string) {
      if (!canAccess(account)) return undefined;
      let token = statusTokens.get(account);
      if (!token) {
        token = newToken();
        members.set(token, account);
        statusTokens.set(account, token);
      }
      return token;
    },
    diagnostics: () => ({
      ...counts,
      connected: [...devices.values()].filter((d) => fresh(lastSeen(d))).length,
    }),
  };
}

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>;
