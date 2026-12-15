import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import {
  installRunnerDependencies,
  prepareRunnerModuleDirectory,
  runnerDependenciesChanged,
  runnerWorkerFiles,
} from "./runner/worker-files.cjs";

const systemctl = promisify(execFile);
const safePath = /^\/[a-zA-Z0-9._/-]+$/;

export type LocalRunnerOptions = {
  unitDir: string;
  storage: string;
  bundledWorker: string;
  unitName?: string;
  withHubSync?: boolean;
};

function validPath(path: string) {
  if (!isAbsolute(path) || !safePath.test(path))
    throw new Error("unsupported_path");
  return path;
}

export function previewUnit(
  node: string,
  worker: string,
  heartbeat: string,
  production = false,
) {
  return [
    "[Unit]",
    production
      ? "Description=HooshiX Background Runner"
      : "Description=HooshiX background runner (local preview)",
    "[Service]",
    "Type=simple",
    "ExecStart=" + [node, worker, heartbeat].map(validPath).join(" "),
    "NoNewPrivileges=yes",
    "UMask=0077",
    "Restart=on-failure",
    "RestartSec=2",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// Only a fixed packaged helper is started. This prototype accepts no remote job payload.
export function createLocalBackgroundRunner(options: LocalRunnerOptions) {
  const name = options.unitName ?? "hooshix-background-preview.service";
  if (
    !/^hooshix-background-(?:runner(?:-[a-f0-9]{24})?|preview(?:-test-[a-zA-Z0-9]+)?)\.service$/.test(
      name,
    )
  )
    throw new Error("invalid_service_identity");
  const unit = join(options.unitDir, name);
  const marker = options.withHubSync
    ? "# Owned by HooshiX Background Runner\n"
    : "# Owned by HooshiX local runner preview\n";
  const worker = join(options.storage, "background-runner-agent.cjs");
  const heartbeat = join(options.storage, "heartbeat.json");
  const workerFiles = runnerWorkerFiles(
    options.bundledWorker,
    worker,
    options.withHubSync ? "linux" : "preview",
  );
  const run = async (...args: string[]) =>
    systemctl("/usr/bin/systemctl", ["--user", ...args], {
      timeout: 8000,
      maxBuffer: 16_384,
    });
  const readOwnedUnit = async () => {
    try {
      const entry = await lstat(unit);
      if (
        !entry.isFile() ||
        entry.isSymbolicLink() ||
        entry.uid !== process.getuid?.() ||
        entry.size > 4096
      )
        throw new Error("unexpected_service");
      const content = await readFile(unit, "utf8");
      if (!content.startsWith(marker)) throw new Error("unexpected_service");
      return content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };

  function configuredNode(text: string) {
    const node = text.match(/^ExecStart=(\S+)/m)?.[1];
    if (
      !node ||
      text !==
        marker + previewUnit(node, worker, heartbeat, options.withHubSync)
    )
      throw new Error("unexpected_service");
    return node;
  }
  async function control(node: string, action: "enable" | "disable" | "state") {
    const { stdout } = await systemctl(node, [worker, heartbeat, action], {
      timeout: 3500,
      maxBuffer: 4096,
    });
    if (stdout.trim() === "enabled") return true;
    if (stdout.trim() === "disabled") return false;
    throw new Error("runner_state_unconfirmed");
  }

  const status = async () => {
    const current = await readOwnedUnit();
    if (!current) return "not_installed";
    try {
      const { stdout } = await run(
        "show",
        "--property=ActiveState",
        "--property=MainPID",
        name,
      );
      const state = stdout.match(/^ActiveState=(\S+)$/m)?.[1];
      if (state === "active") {
        if (!(await control(configuredNode(current), "state")))
          return "draining";
        const pid = Number(stdout.match(/^MainPID=(\d+)$/m)?.[1]);
        const entry = await lstat(heartbeat).catch(() => undefined);
        if (!entry?.isFile() || entry.size > 4096) return "unconfirmed";
        const observed = JSON.parse(await readFile(heartbeat, "utf8"));
        if (
          pid > 0 &&
          observed.pid === pid &&
          typeof observed.observedAt === "number" &&
          Date.now() >= observed.observedAt &&
          Date.now() - observed.observedAt < 4000 &&
          observed.accepting === true
        )
          return observed.hubAuthorized === false
            ? "hub_auth_rejected"
            : "running";
        return "unconfirmed";
      }
      if (state === "inactive") return "stopped";
      return "unconfirmed";
    } catch {
      return "unconfirmed";
    }
  };

  async function requireMissingUnit() {
    const { stdout } = await run(
      "show",
      "--property=LoadState,ActiveState,MainPID,FragmentPath",
      name,
    );
    const fields = new Set(stdout.trimEnd().split("\n"));
    if (
      ![
        "LoadState=not-found",
        "ActiveState=inactive",
        "MainPID=0",
        "FragmentPath=",
      ].every((field) => fields.has(field))
    )
      throw new Error("unexpected_service");
  }

  async function workerChanges() {
    const changed: [string, string][] = [];
    for (const [source, dest] of workerFiles) {
      const row = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (
        row &&
        (!row.isFile() || row.uid !== process.getuid?.() || row.nlink !== 1)
      )
        throw new Error("unsafe_runner_worker");
      if (!row || !(await readFile(dest)).equals(await readFile(source)))
        changed.push([source, dest]);
    }
    return changed;
  }

  async function installWorkerChanges(changed: readonly [string, string][]) {
    await installRunnerDependencies(options.bundledWorker, options.storage);
    const staged: [string, string][] = [];
    try {
      for (const [source, dest] of changed) {
        const temporary = join(
          options.storage,
          "runner-upgrade-" + randomUUID(),
        );
        await copyFile(source, temporary, fsConstants.COPYFILE_EXCL);
        staged.push([temporary, dest]);
      }
      // workerFiles orders dependencies before the entry point.
      for (const [temporary, dest] of staged) await rename(temporary, dest);
    } finally {
      for (const [temporary] of staged) await rm(temporary, { force: true });
    }
  }

  async function enable(executable: string) {
    if (process.platform !== "linux") throw new Error("unsupported_platform");
    const node = validPath(await realpath(executable));
    if (basename(node) !== "node") throw new Error("not_node");
    await access(node, fsConstants.X_OK);
    // Verify that the user-selected executable is a working Node runtime before writing the unit.
    const { stdout } = await systemctl(node, ["--version"], {
      timeout: 3000,
      maxBuffer: 2048,
    });
    const version = /^v(\d+)\.\d+\.\d+\s*$/.exec(stdout);
    if (!version || Number(version[1]) < 24)
      throw new Error("unsupported_node");
    const unitText =
      marker + previewUnit(node, worker, heartbeat, options.withHubSync);
    const previous = await readOwnedUnit();
    if (previous !== undefined && previous !== unitText)
      throw new Error("unexpected_service");
    await mkdir(options.storage, { recursive: true, mode: 0o700 });
    const storage = await lstat(options.storage);
    if (
      !storage.isDirectory() ||
      storage.isSymbolicLink() ||
      storage.uid !== process.getuid?.() ||
      (storage.mode & 0o077) !== 0 ||
      (await realpath(options.storage)) !== options.storage
    )
      throw new Error("unsafe_storage");
    await mkdir(options.unitDir, { recursive: true, mode: 0o700 });
    if (previous === undefined || options.withHubSync)
      await prepareRunnerModuleDirectory(options.storage);
    if (previous === undefined) {
      // An interrupted install can leave files without a service. Never adopt another unit.
      await requireMissingUnit();
      await installWorkerChanges(await workerChanges());
      await requireMissingUnit();
      await writeFile(unit, unitText, { flag: "wx", mode: 0o600 });
    } else if (options.withHubSync) {
      const changed = await workerChanges();
      if (
        changed.length ||
        (await runnerDependenciesChanged(
          options.bundledWorker,
          options.storage,
        ))
      ) {
        if ((await status()) !== "stopped")
          throw new Error("disable_runner_and_wait_before_upgrade");
        await installWorkerChanges(changed);
      }
    }
    await run("daemon-reload");
    await control(node, "enable");
    try {
      await run("enable", "--now", name);
    } catch (error) {
      await control(node, "disable").catch(() => undefined);
      if (previous === undefined)
        await run("disable", name).catch(() => undefined);
      throw error;
    }
    for (let i = 0; i < 20; i++) {
      const state = await status();
      if (state !== "unconfirmed") return state;
      await sleep(250);
    }
    return status();
  }

  async function disable() {
    if (process.platform !== "linux") throw new Error("unsupported_platform");
    const current = await readOwnedUnit();
    if (!current) return "not_installed";
    await control(configuredNode(current), "disable");
    await run("disable", name);
    for (let i = 0; i < 4; i++) {
      const state = await status();
      if (state !== "draining") return state;
      await sleep(200);
    }
    return status();
  }

  async function inspect() {
    try {
      if (!(await installedNode()))
        return { enabled: false, state: "stopped" } as const;
    } catch (error) {
      if (error instanceof Error && error.message === "unexpected_service")
        return { enabled: false, state: "conflict" } as const;
      throw error;
    }
    const { stdout } = await run(
      "show",
      "--property=UnitFileState",
      "--value",
      name,
    );
    const enabled = /^enabled(?:-runtime)?$/.test(stdout.trim());
    const state = await status();
    return {
      enabled,
      state: state === "not_installed" ? "stopped" : state,
    } as const;
  }
  async function installedNode() {
    const current = await readOwnedUnit();
    return current === undefined ? undefined : configuredNode(current);
  }
  return { enable, disable, status, inspect, installedNode };
}

export function createProfileBackgroundRunner(options: LocalRunnerOptions) {
  const suffix = createHash("sha256")
    .update(options.storage)
    .digest("hex")
    .slice(0, 24);
  const scoped = createLocalBackgroundRunner({
    ...options,
    unitName: "hooshix-background-runner-" + suffix + ".service",
  });
  const legacy = createLocalBackgroundRunner({
    ...options,
    unitName: "hooshix-background-runner.service",
  });
  async function hasUnit(runner: typeof scoped) {
    try {
      return !!(await runner.installedNode());
    } catch (error) {
      if (error instanceof Error && error.message === "unexpected_service")
        return false;
      throw error;
    }
  }
  async function manager() {
    // Keep an existing profile service. Reuse the old global name only for its owner.
    if (await hasUnit(scoped)) return scoped;
    if (await hasUnit(legacy)) return legacy;
    return scoped;
  }
  return {
    enable: async (node: string) => (await manager()).enable(node),
    disable: async () => (await manager()).disable(),
    inspect: async () => (await manager()).inspect(),
    installedNode: async () => (await manager()).installedNode(),
  };
}
