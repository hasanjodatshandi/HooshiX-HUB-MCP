type DeviceState = {
  devices: Map<string, DeviceRecord>;
  claims: Map<string, number>;
};

import {
  constants as flags,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  digest,
  type DeviceRecord,
  type DeviceRegistration,
  type DeviceStore,
} from "../domain.js";
import { isAccountId } from "../../account-access.js";
import { dirname, isAbsolute, join, resolve } from "node:path";

const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const maxStateBytes = 96 * 1024;
const privateFile = (meta: Stats) =>
  meta.isFile() &&
  meta.uid === process.getuid?.() &&
  (meta.mode & 0o777) === 0o600 &&
  meta.nlink === 1 &&
  meta.size < maxStateBytes;

// Store device names and fingerprints without retaining raw device keys or pairing tokens.
export function openDeviceStore(
  path: string,
  owners: readonly string[],
  {
    initialize = false,
    isAccountActive,
  }: { initialize?: boolean; isAccountActive?: (id: string) => boolean } = {},
): DeviceStore {
  if (!isAbsolute(path)) throw new Error("Use an absolute device store path");
  const appDir = dirname(resolve(path));
  const folder = lstatSync(appDir);
  if (
    !folder.isDirectory() ||
    folder.uid !== process.getuid?.() ||
    (folder.mode & 0o777) !== 0o700
  ) {
    throw new Error("Device store directory must be private");
  }
  const allowed = new Set(owners);
  function validate(input: unknown): DeviceState {
    if (!input || typeof input !== "object")
      throw new Error("Invalid device state");
    const state = input as Partial<{
      version: number;
      devices: DeviceRecord[];
      claims: [string, number][];
    }>;
    if (
      !state ||
      (state.version !== 1 && state.version !== 2 && state.version !== 3) ||
      !Array.isArray(state.devices) ||
      !Array.isArray(state.claims) ||
      state.claims.length > 512
    )
      throw new Error("Invalid device state");
    if (
      state.devices.some(
        (record) =>
          !Array.isArray(record) ||
          record.length < 2 ||
          record.length > (state.version === 3 ? 4 : 3) ||
          (!isAccountActive
            ? !allowed.has(record[0])
            : !isAccountId(record[0])) ||
          !isDigest(record[1]) ||
          (record.length >= 3 &&
            !(record.length === 4 && record[2] === null) &&
            (typeof record[2] !== "string" ||
              !record[2].trim() ||
              record[2].length > 120)) ||
          (record.length === 4 &&
            (!record[3] ||
              !Number.isSafeInteger(record[3].generation) ||
              record[3].generation < 0 ||
              (record[3].installationId !== undefined &&
                !isDigest(record[3].installationId)))),
      )
    )
      throw new Error("Invalid device records");
    const devices = new Map(state.devices.map((record) => [record[1], record])),
      claims = new Map(state.claims);
    const legacy = state.devices.filter((record) => record.length === 2);
    if (
      devices.size !== state.devices.length ||
      claims.size !== state.claims.length ||
      new Set(legacy.map(([account]) => account)).size !== legacy.length ||
      (state.version === 1 && legacy.length !== state.devices.length) ||
      [...claims].some(
        ([hash, expires]) =>
          !isDigest(hash) || !Number.isSafeInteger(expires) || expires <= 0,
      )
    ) {
      throw new Error("Invalid device records");
    }
    return { devices, claims };
  }

  function write(
    devices: DeviceState["devices"],
    claims: DeviceState["claims"],
  ) {
    const state = {
      version: Math.max(
        1,
        ...[...devices.values()].map((record) => record.length - 1),
      ),
      devices: [...devices.values()],
      claims: [...claims],
    };
    validate(state);
    const encoded = JSON.stringify(state) + "\n";
    // Never replace a readable file with state that startup would reject.
    if (Buffer.byteLength(encoded) >= maxStateBytes)
      throw new Error("Device state exceeds the storage limit");
    const temporary = join(appDir, ".devices-" + randomUUID());
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, encoded);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } finally {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
        )
          throw error;
      }
    }
    const dir = openSync(appDir, flags.O_RDONLY | flags.O_DIRECTORY);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  let state: DeviceState;
  try {
    const fd = openSync(
      path,
      flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK,
    );
    try {
      if (!privateFile(fstatSync(fd)))
        throw new Error("Device state must be a private regular file");
      state = validate(JSON.parse(readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT") ||
      !initialize
    )
      throw error;
    state = { devices: new Map(), claims: new Map() };
    write(state.devices, state.claims);
  }
  return {
    entries: () => [...state.devices.values()],
    purgeAccount(account) {
      const devices = new Map(
        [...state.devices].filter(([, record]) => record[0] !== account),
      );
      if (devices.size === state.devices.size) return;
      write(devices, state.claims);
      state.devices = devices;
    },
    // Persist the change before acknowledging it to the device.
    set(
      account: string,
      hash: string | null,
      name?: string,
      removeHashes?: readonly string[],
      registration?: DeviceRegistration,
    ) {
      if (!(isAccountActive ?? ((id: string) => allowed.has(id)))(account))
        throw new Error("Unknown device owner");
      const devices = new Map(state.devices);
      for (const [key, record] of devices) {
        if (
          record[0] === account &&
          (removeHashes
            ? removeHashes.includes(key)
            : !name && !record[2] && !record[3]?.installationId)
        )
          devices.delete(key);
      }
      if (hash !== null) {
        devices.set(
          hash,
          registration
            ? [account, hash, name ?? null, registration]
            : name
              ? [account, hash, name]
              : [account, hash],
        );
      }
      write(devices, state.claims);
      state.devices = devices;
    },
    claim(jti: string, expires: number, now: number) {
      const hash = digest(jti);
      const claims = new Map(
        [...state.claims].filter(([, until]) => until > now),
      );
      if (claims.has(hash) || claims.size >= 512 || expires <= now)
        return false;
      claims.set(hash, expires);
      write(state.devices, claims);
      state.claims = claims;
      return true;
    },
  };
}
