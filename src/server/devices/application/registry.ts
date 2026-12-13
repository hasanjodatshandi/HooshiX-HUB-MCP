import { randomBytes } from "node:crypto";
import {
  digest,
  projectDeviceId,
  publicDeviceId,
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
  const devices = new Map<string, Map<string, Device>>();
  function register(device: Device) {
    const owned = devices.get(device.account) ?? new Map<string, Device>();
    owned.set(projectDeviceId(device.keyHash), device);
    devices.set(device.account, owned);
    byToken.set(device.keyHash, device);
  }
  const byToken = new Map<string, Device>();
  // Restore registered devices, but wait for a fresh heartbeat after restart.
  for (const [account, keyHash, name] of deviceStore?.entries() ?? []) {
    if ((!isAccountActive && !ownerIds.has(account)) || byToken.has(keyHash))
      throw new Error("Invalid saved device");
    register({ account, keyHash, name, lastSeen: undefined });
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
  const ownedDevices = (account: string) =>
    canAccess(account) ? [...(devices.get(account)?.values() ?? [])] : [];
  function resolveBindingId(account: string, selector: string) {
    const matches = ownedDevices(account)
      .map((device) => projectDeviceId(device.keyHash))
      .filter((id) => selector === id || selector === publicDeviceId(id));
    return matches.length === 1 ? matches[0] : undefined;
  }
  function activeDevice(account: string, deviceId?: string) {
    const owned = ownedDevices(account);
    const bindingId = deviceId
      ? resolveBindingId(account, deviceId)
      : undefined;
    const device = deviceId
      ? bindingId && devices.get(account)?.get(bindingId)
      : owned.length === 1
        ? owned[0]
        : undefined;
    return owned.length > 0 && device && fresh(lastSeen(device))
      ? device
      : undefined;
  }
  function stateOf(device: Device): DeviceState {
    return !fresh(lastSeen(device))
      ? "offline"
      : now() - lastSeen(device) <= freshStatusMs
        ? "ready"
        : "unreachable";
  }

  function remove(device: Device) {
    cancelJobs(device.keyHash);
    const owned = devices.get(device.account);
    owned?.delete(projectDeviceId(device.keyHash));
    if (!owned?.size) devices.delete(device.account);
    byToken.delete(device.keyHash);
  }

  function enroll(account: string, requestedKey?: string, name?: string) {
    const token = requestedKey ?? newToken();
    const keyHash = digest(token);
    const owned = ownedDevices(account);
    const old = !name && owned.find((device) => !device.name);
    if (!old && owned.length >= 16)
      return { error: "device_limit_reached" } as const;
    deviceStore?.set(account, keyHash, name);
    if (old) remove(old);
    register({ account, keyHash, name, lastSeen: undefined });
    counts.enrolled++;
    return { deviceToken: token };
  }

  return {
    activeDevice,
    resolveBindingId,
    interactiveActive,
    runnerHeartbeat(device: Device) {
      runnerLastSeen.set(device, now());
    },
    canAccess,
    enroll,
    ownsKey(account: string, keyHash: string) {
      return canAccess(account) && byToken.get(keyHash)?.account === account;
    },
    listDevices(account: string) {
      return ownedDevices(account).map((device) => ({
        device_id: projectDeviceId(device.keyHash),
        name: device.name ?? "Device",
        state: stateOf(device),
      }));
    },
    getByKeyHash: (keyHash: string) => byToken.get(keyHash),
    isCurrent(device: Device) {
      return (
        byToken.get(device.keyHash) === device && canAccess(device.account)
      );
    },
    disconnect(device: Device) {
      deviceStore?.set(device.account, null, undefined, device.keyHash);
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
      const states = ownedDevices(owner).map(stateOf);
      if (!states.some((state) => state !== "offline")) {
        counts.offlineReplies++;
        return "offline";
      }
      // A recent authenticated heartbeat is enough to report the device as ready.
      if (states.includes("ready")) {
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
      connected: [...byToken.values()].filter((d) => fresh(lastSeen(d))).length,
    }),
  };
}

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>;
