import { randomBytes, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export async function deviceInstallationId(storage: string) {
  const file = join(storage, "device-installation-id");
  async function read() {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size !== 43)
      throw new Error("Invalid HooshiX installation ID.");
    const id = await readFile(file, "utf8");
    if (!/^[A-Za-z0-9_-]{43}$/.test(id))
      throw new Error("Invalid HooshiX installation ID.");
    return id;
  }
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const id = randomBytes(32).toString("base64url");
  const staged = file + "." + randomUUID();
  await writeFile(staged, id, { flag: "wx", mode: 0o600 });
  try {
    // Publish a complete file without replacing the ID from another VS Code window.
    await link(staged, file);
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return await read();
  } finally {
    await unlink(staged);
  }
}
