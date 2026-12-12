import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const previewModules = [
  "runner/orm-database.cjs",
  "runner/entities.cjs",
  "runner/preview.cjs",
  "runner/sqlite-preview.cjs",
  "background-runner-preview-store.cjs",
];
const syncModules = [
  "runner/terminal-protocol.cjs",
  "runner/device-worker.cjs",
  "terminal.cjs",
  "runner-file-executor.cjs",
  "runner/protocol.cjs",
  "runner/sqlite-store.cjs",
  "runner/sync.cjs",
  "runner/transport.cjs",
  "background-runner-credential.cjs",
  "background-runner-sync.cjs",
];
const linuxProfileModules = [
  "background-runner-project-grant.cjs",
  "background-runner-project-profile.cjs",
  "device-work-folder.cjs",
  "original-project-view.cjs",
];
const windowsProfileModules = [
  "device-work-folder.cjs",
  "background-runner-windows-node-profile.cjs",
];

export function runnerWorkerFiles(
  bundledWorker: string,
  installedWorker: string,
  mode: "preview" | "sync" | "linux" | "win32",
): [source: string, destination: string][] {
  const source = dirname(bundledWorker);
  const storage = dirname(installedWorker);
  const dependencies = [
    ...previewModules,
    ...(mode === "preview" ? [] : syncModules),
    ...(mode === "linux" ? linuxProfileModules : []),
    ...(mode === "win32" ? windowsProfileModules : []),
  ];
  const nativeName =
    mode === "win32" || (mode === "sync" && process.platform === "win32")
      ? "hooshix-native-file-writer.exe"
      : "hooshix-native-file-writer";
  const native = join("native", nativeName);
  if (mode !== "preview" && existsSync(join(source, native)))
    dependencies.push(native);
  return [
    ...dependencies.map((name): [string, string] => [
      join(source, name),
      join(storage, name),
    ]),
    [bundledWorker, installedWorker],
  ];
}

export async function prepareRunnerModuleDirectory(storage: string) {
  for (const name of ["runner", "native"]) {
    const directory = join(storage, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const checked = await lstat(directory);
    const real = await realpath(directory);
    if (
      !checked.isDirectory() ||
      checked.isSymbolicLink() ||
      relative(directory, real) !== "" ||
      (process.platform !== "win32" &&
        (checked.uid !== process.getuid?.() || (checked.mode & 0o077) !== 0))
    ) {
      throw new Error("unsafe_runner_module_directory");
    }
  }
}

const dependencyManifests = [
  "@mikro-orm/core/package.json",
  "@mikro-orm/sql/package.json",
  "kysely/package.json",
];

const dependencyDirectory = (root: string) =>
  join(root, "runner", "node_modules");

export async function runnerDependenciesChanged(
  bundledWorker: string,
  storage: string,
) {
  const source = dependencyDirectory(dirname(bundledWorker));
  const destination = dependencyDirectory(storage);
  for (const name of dependencyManifests) {
    const expected = await readFile(join(source, name));
    const actual = await readFile(join(destination, name)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (!actual?.equals(expected)) return true;
  }
  return false;
}

/** Replace the dependencies only while the worker is stopped. */
export async function installRunnerDependencies(
  bundledWorker: string,
  storage: string,
) {
  if (!(await runnerDependenciesChanged(bundledWorker, storage))) return;
  await prepareRunnerModuleDirectory(storage);
  const target = dependencyDirectory(storage);
  const scratch = await mkdtemp(join(dirname(target), "deps-"));
  const backup = join(scratch, "previous");
  const staged = join(scratch, "next");
  let moved = false;
  let canRemoveScratch = true;
  try {
    await cp(dependencyDirectory(dirname(bundledWorker)), staged, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    try {
      const current = await lstat(target);
      if (!current.isDirectory() || current.isSymbolicLink())
        throw new Error("unsafe_runner_dependencies");
      await rename(target, backup);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(staged, target);
  } catch (error) {
    if (moved) {
      canRemoveScratch = false;
      await rename(backup, target);
      canRemoveScratch = true;
    }
    throw error;
  } finally {
    if (canRemoveScratch) await rm(scratch, { recursive: true, force: true });
  }
}
