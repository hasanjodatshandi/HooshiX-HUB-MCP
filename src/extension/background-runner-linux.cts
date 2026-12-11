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
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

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
    !/^hooshix-background-(?:runner|preview(?:-test-[a-zA-Z0-9]+)?)\.service$/.test(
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
  const bundledStore = join(
    options.bundledWorker,
    "..",
    "background-runner-preview-store.cjs",
  );
  const hubModules = [
    "background-runner-credential.cjs","background-runner-sync.cjs",
    "background-runner-project-grant.cjs","background-runner-project-profile.cjs",
    "device-work-folder.cjs","original-project-view.cjs",
  ];
  const installedStore = join(
    options.storage,
    "background-runner-preview-store.cjs",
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
        "--value",
        name,
      );
      if (stdout.trim() === "active")
        return (await control(configuredNode(current), "state"))
          ? "running"
          : "draining";
      if (stdout.trim() === "inactive") return "stopped";
      return "unconfirmed";
    } catch {
      return "unconfirmed";
    }
  };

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
    if (previous === undefined) {
      await copyFile(options.bundledWorker, worker, fsConstants.COPYFILE_EXCL);
      let copiedStore = false;
      const copiedModules: string[] = [];
      try {
        await copyFile(bundledStore, installedStore, fsConstants.COPYFILE_EXCL);
        copiedStore = true;
        if (options.withHubSync)
          for (const name of hubModules) {
            const destination = join(options.storage, name);
            await copyFile(
              join(options.bundledWorker, "..", name),
              destination,
              fsConstants.COPYFILE_EXCL,
            );
            copiedModules.push(destination);
          }
        await writeFile(unit, unitText, { flag: "wx", mode: 0o600 });
      } catch (error) {
        await rm(worker, { force: true });
        if (copiedStore) await rm(installedStore, { force: true });
        for (const file of copiedModules) await rm(file, { force: true });
        throw error;
      }
    }
    if (previous !== undefined && options.withHubSync) {
      // Only replace an older packaged worker while disabled and fully stopped.
      const updates = [[options.bundledWorker,worker],[bundledStore,installedStore],
        ...hubModules.map(name => [join(options.bundledWorker,"..",name),join(options.storage,name)])] as [string,string][];
      const changed: [string,string][]=[];
      for (const [source,dest] of updates) {
        const expected=await readFile(source);
        const installed=await readFile(dest).catch((e:NodeJS.ErrnoException)=>{
          if(e.code==="ENOENT") return undefined;
          throw e;
        });
        if(!installed?.equals(expected)) changed.push([source,dest]);
      }
      if(changed.length) {
        const state=await status();
        if(state!=="stopped") throw new Error("disable_runner_and_wait_before_upgrade");
        const staged: [string,string][]=[];
        try {
          for(const [source,dest] of changed) {
            const temporary=join(options.storage,"runner-upgrade-"+randomUUID());
            await copyFile(source,temporary,fsConstants.COPYFILE_EXCL);
            staged.push([temporary,dest]);
          }
          // Install dependencies before the entry point; no job can run while stopped.
          staged.sort((a,b)=>Number(a[1]===worker)-Number(b[1]===worker));
          for(const [temporary,dest] of staged) await rename(temporary,dest);
        } finally {
          for(const [temporary] of staged) await rm(temporary,{force:true});
        }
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
    if (!(await readOwnedUnit()))
      return { enabled: false, state: "stopped" } as const;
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
