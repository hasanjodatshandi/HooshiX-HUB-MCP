import { lstat, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isAccountId } from "./account-access.js";

const prefix = ".purged-account-";
function marker(deviceStatePath: string, id: string) {
  if (!isAccountId(id)) throw new Error("Invalid account deletion ID");
  return join(dirname(deviceStatePath), prefix + id);
}

export async function accountDataPurged(deviceStatePath: string, id: string) {
  const file = await lstat(marker(deviceStatePath, id)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (!file) return false;
  if (
    !file.isFile() ||
    file.uid !== process.getuid?.() ||
    (file.mode & 0o777) !== 0o600 ||
    file.nlink !== 1 ||
    file.size !== 0
  )
    throw new Error("Invalid account deletion marker");
  return true;
}

// Only the Hub writes markers. The identity service reads them from its read-only view.
export async function markAccountDataPurged(
  deviceStatePath: string,
  id: string,
) {
  await writeFile(marker(deviceStatePath, id), "", { flag: "wx", mode: 0o600 });
}

export async function pruneAccountDeletionMarkers(
  deviceStatePath: string,
  pending: ReadonlySet<string>,
) {
  for (const name of await readdir(dirname(deviceStatePath))) {
    if (!name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length);
    if (
      isAccountId(id) &&
      !pending.has(id) &&
      (await accountDataPurged(deviceStatePath, id))
    )
      await unlink(marker(deviceStatePath, id));
  }
}
