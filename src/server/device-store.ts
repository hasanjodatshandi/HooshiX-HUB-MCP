type DeviceState = {
  devices: Map<string, string>;
  claims: Map<string, number>;
};
export type DeviceStore = ReturnType<typeof openDeviceStore>;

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
import { createHash, randomUUID } from "node:crypto";
import { isAccountId } from "./account-access.js";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const maxStateBytes = 96 * 1024;
const privateFile = (meta: Stats) =>
  meta.isFile() &&
  meta.uid === process.getuid?.() &&
  (meta.mode & 0o777) === 0o600 &&
  meta.nlink === 1 &&
  meta.size < maxStateBytes;

// Store only device-key fingerprints and one-time token identifiers.
export function openDeviceStore(
  path: string,
  owners: readonly string[],
  {
    initialize = false,
    isAccountActive,
  }: { initialize?: boolean; isAccountActive?: (id: string) => boolean } = {},
) {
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
      devices: [string, string][];
      claims: [string, number][];
    }>;
    if (
      !state ||
      state.version !== 1 ||
      !Array.isArray(state.devices) ||
      !Array.isArray(state.claims) ||
      (!isAccountActive && state.devices.length > allowed.size) ||
      state.claims.length > 512
    )
      throw new Error("Invalid device state");
    const devices = new Map(state.devices),
      claims = new Map(state.claims);
    if (
      devices.size !== state.devices.length ||
      claims.size !== state.claims.length ||
      new Set(devices.values()).size !== devices.size ||
      [...devices].some(
        ([id, hash]) =>
          !(isAccountActive
            ? typeof id === "string" && isAccountId(id)
            : allowed.has(id)) || !isDigest(hash),
      ) ||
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
    const state = { version: 1, devices: [...devices], claims: [...claims] };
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
    entries: () => [...state.devices],
    // Persist the change before acknowledging it to the device.
    set(account: string, hash: string | null) {
      if (!(isAccountActive ?? ((id: string) => allowed.has(id)))(account))
        throw new Error("Unknown device owner");
      const devices = new Map(state.devices);
      if (hash === null) devices.delete(account);
      else devices.set(account, hash);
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
