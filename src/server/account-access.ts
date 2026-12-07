import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";

// This private file controls hub access; replace it atomically when updating it.
export const isAccountId = (id: string) =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export function readAllowedAccounts(path: string): Set<string> {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > 1024 * 1024
    )
      throw new Error("Account access file must be private");
    const text = readFileSync(fd, "utf8").trim();
    // An empty file denies access to all accounts; it does not disable access checks.
    const ids = text ? text.split(/\s+/) : [];
    const unique = new Set(ids);
    if (unique.size !== ids.length || ids.some((id) => !isAccountId(id)))
      throw new Error("Invalid account access list");
    return unique;
  } finally {
    closeSync(fd);
  }
}

export function accountAccess(path: string) {
  return (id: string) => {
    try {
      return readAllowedAccounts(path).has(id);
    } catch {
      return false;
    }
  };
}

/**
 * Wraps the existing hub access check with a local revocation list, independent of Keycloak.
 * An account on the list is denied even if its login token or device key is still valid.
 * Other accounts follow the existing access rules. If the list cannot be loaded, deny access.
 */
export function withRevokedAccounts(
  base: (id: string) => boolean,
  path: string,
  now = Date.now,
) {
  let recheckAt = 0;
  let revoked: Set<string> | undefined;
  return (id: string) => {
    if (!base(id)) return false;
    const time = now();
    if (time >= recheckAt || !recheckAt) {
      recheckAt = time + 1000;
      try {
        revoked = readAllowedAccounts(path);
      } catch {
        // Do not accept credentials if the configured revocation list cannot be read.
        revoked = undefined;
      }
    }
    return revoked !== undefined && !revoked.has(id);
  };
}
