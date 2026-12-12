import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Open only the project database in an owner-only directory.
export function prepareProjectDatabasePath(path: string) {
  if (!isAbsolute(path) || basename(path) !== "projects.sqlite")
    throw new Error("Use an absolute projects.sqlite path");
  const uid = process.getuid?.();
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700)
    throw new Error("Project database directory must be private");
  function checkFile(file: string, optional = false) {
    try {
      const row = lstatSync(file);
      if (
        !row.isFile() ||
        row.uid !== uid ||
        row.nlink !== 1 ||
        (row.mode & 0o077) !== 0
      )
        throw new Error("Project database files must be private");
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
    }
  }
  checkFile(path, true);
  for (const suffix of ["-journal", "-wal", "-shm"])
    checkFile(path + suffix, true);
  closeSync(
    openSync(
      path,
      constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    ),
  );
  checkFile(path);
}

export function configureProjectSqlite(db: DatabaseSync) {
  // EXTRA syncs the journal directory before a DELETE-mode commit is acknowledged.
  db.exec(
    "PRAGMA busy_timeout = 250; PRAGMA synchronous = EXTRA; PRAGMA foreign_keys = ON",
  );
  if (
    db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
    db.prepare("PRAGMA synchronous").get()?.synchronous !== 3
  )
    throw new Error("Project database durability settings were not applied");
}
