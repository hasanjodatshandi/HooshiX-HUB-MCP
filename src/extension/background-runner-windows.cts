import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fs } from "node:fs";
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import {
  windowsRunnerLauncher,
  windowsRunnerTask,
} from "./background-runner-windows-task.cjs";

import {
  installRunnerDependencies,
  prepareRunnerModuleDirectory,
  runnerDependenciesChanged,
  runnerWorkerFiles,
} from "./runner/worker-files.cjs";

const exec = promisify(execFile);
type Options = { storage: string; bundledWorker: string; windowsDir: string };
type Task = ReturnType<typeof windowsRunnerTask>;

export function decodeWindowsTaskXml(bytes: Buffer) {
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe) ||
    (bytes[0] === 0x3c && bytes[1] === 0x00) ||
    (bytes[0] === 0x0d && bytes[1] === 0x00)
  )
    return new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
  if (
    (bytes[0] === 0xfe && bytes[1] === 0xff) ||
    (bytes[0] === 0x00 && bytes[1] === 0x3c)
  )
    return new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function responseXml(output: string) {
  // Task Scheduler may serialize apostrophes, quotes and whitespace differently.
  return output
    .replace(/^\uFEFF/, "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\r/g, "");
}

export function windowsRunnerHasRestartPolicy(output: string) {
  const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(output)?.[1];
  if (!settings) return false;
  const restart = /<RestartOnFailure>\s*([\s\S]*?)\s*<\/RestartOnFailure>/.exec(
    settings,
  )?.[1];
  if (!restart) return false;
  // Task Scheduler exports Count before Interval on some Windows versions.
  return /^(?:<Count>3<\/Count>\s*<Interval>PT1M<\/Interval>|<Interval>PT1M<\/Interval>\s*<Count>3<\/Count>)$/.test(
    restart,
  );
}

export function matchesWindowsRunnerTask(
  output: string,
  expected: Task,
  sid: string,
) {
  return windowsRunnerTaskMismatch(output, expected, sid) === undefined;
}

export function windowsRunnerTaskMismatch(
  output: string,
  expected: Task,
  sid: string,
  actualRunLevel?: number,
) {
  const clean = responseXml(output).replace(/<!--[\s\S]*?-->/g, "");
  if (
    clean.length > 16000 ||
    clean.includes("\0") ||
    !/<Task(?:\s|>)/.test(clean)
  )
    return "xml";
  if (!clean.includes("<Description>HooshiX Background Runner</Description>"))
    return "description";
  const principal = /<Principal(?:\s[^>]*)?>([\s\S]*?)<\/Principal>/.exec(
    clean,
  )?.[1];
  if (
    !principal ||
    clean.match(/<Principal(?:>|\s)/g)?.length !== 1 ||
    !principal.includes("<UserId>" + sid + "</UserId>")
  )
    return "principal";
  if (!principal.includes("<LogonType>InteractiveToken</LogonType>"))
    return "logon-type";
  if (
    /<RunLevel>HighestAvailable<\/RunLevel>/.test(principal) ||
    (actualRunLevel !== undefined && actualRunLevel !== 0) ||
    (actualRunLevel === undefined &&
      !principal.includes("<RunLevel>LeastPrivilege</RunLevel>"))
  )
    return "run-level";
  if (
    !clean.includes("<Command>" + responseXml(expected.command) + "</Command>")
  )
    return "executable";
  if (
    !clean.includes(
      "<Arguments>" + responseXml(expected.argumentsValue) + "</Arguments>",
    )
  )
    return "arguments";
  if (
    clean.match(/<Exec(?:>|\s)/g)?.length !== 1 ||
    /<(?:ComHandler|ShowMessage|SendEmail|BootTrigger)\b/.test(clean)
  )
    return "actions";
  return undefined;
}

export function windowsRunnerTaskStatusScript(name: string) {
  if (!/^[A-Za-z0-9.-]{1,140}$/.test(name))
    throw new Error("invalid_windows_task_name");
  return (
    "$ErrorActionPreference='Stop';" +
    "$s=New-Object -ComObject 'Schedule.Service';$s.Connect();" +
    "$f=$s.GetFolder('\\');" +
    "try{$t=$f.GetTask('" +
    name +
    "')}catch{" +
    "$e=$_.Exception;while($e){" +
    "if($e.HResult -eq -2147024894){[Console]::Write('missing');exit 0};" +
    "$e=$e.InnerException};throw};" +
    "[Console]::Write([int]$t.Enabled);" +
    "[Console]::Write(':');[Console]::Write([int]$t.State)"
  );
}

type ScheduledTaskStatus = { enabled: boolean; state: number };

export async function reconcileMissingWindowsRunnerState(steps: {
  status: () => Promise<ScheduledTaskStatus | undefined>;
  verifyTask: () => Promise<unknown>;
  hasHeartbeat: () => Promise<unknown>;
  verifyLauncher: () => Promise<unknown>;
  saveState: () => Promise<unknown>;
}) {
  const before = await steps.status();
  if (!before) return false;

  await steps.verifyTask();
  // TASK_STATE_DISABLED; never adopt an enabled, queued or running task.
  if (before.enabled || before.state !== 1 || (await steps.hasHeartbeat()))
    throw new Error("windows_runner_still_draining");
  await steps.verifyLauncher();
  await steps.verifyTask();
  const after = await steps.status();
  if (
    !after ||
    after.enabled ||
    after.state !== 1 ||
    (await steps.hasHeartbeat())
  )
    throw new Error("windows_runner_still_draining");

  await steps.saveState();
  return true;
}

export function createWindowsBackgroundRunner(options: Options) {
  const { storage, bundledWorker, windowsDir } = options;
  const worker = join(storage, "background-runner-agent.cjs");
  const heartbeat = join(storage, "heartbeat.json");
  const evidence = join(storage, "windows-runner.json");
  const launcher = join(storage, windowsRunnerLauncher);
  const bundledLauncher = join(
    dirname(bundledWorker),
    "native",
    windowsRunnerLauncher,
  );

  async function prepareLauncher() {
    // Refuse to overwrite an existing executable at the stable task path.
    try {
      await copyFile(bundledLauncher, launcher, fs.COPYFILE_EXCL);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const installed = await lstat(launcher);
    const bundled = await lstat(bundledLauncher);
    if (
      !installed.isFile() ||
      installed.isSymbolicLink() ||
      !bundled.isFile() ||
      installed.size !== bundled.size ||
      installed.size > 8 * 1024 * 1024 ||
      !(await readFile(launcher)).equals(await readFile(bundledLauncher))
    )
      throw new Error("unexpected_windows_runner_launcher");
  }
  const call = (file: string, args: string[]) =>
    exec(file, args, { timeout: 8000, maxBuffer: 32768, windowsHide: true });
  const utility = (name: string) => win32.join(windowsDir, "System32", name);
  const tool = (...args: string[]) => call(utility("schtasks.exe"), args);
  async function identity() {
    const { stdout } = await call(utility("whoami.exe"), [
      "/user",
      "/fo",
      "csv",
      "/nh",
    ]);
    const matches = stdout.match(/"S-1-5-(?:\d+-){1,13}\d+"/g);
    if (matches?.length !== 1) throw new Error("invalid_windows_sid");
    return matches[0].slice(1, -1);
  }
  async function stateFile() {
    try {
      const file = await lstat(evidence);
      if (!file.isFile() || file.isSymbolicLink() || file.size > 2000)
        throw new Error("unsafe_runner_state");
      const data = JSON.parse(await readFile(evidence, "utf8"));
      if (typeof data.node !== "string" || typeof data.sid !== "string")
        throw new Error("unsafe_runner_state");
      return { node: data.node as string, sid: data.sid as string };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
  }
  async function ownTask(sid: string, node: string) {
    const task = windowsRunnerTask(sid, node, storage);
    const { stdout } = await exec(
      utility("schtasks.exe"),
      ["/Query", "/TN", task.name, "/XML"],
      {
        timeout: 8000,
        maxBuffer: 32768,
        windowsHide: true,
        encoding: "buffer",
      },
    );
    let decoded: string;
    try {
      decoded = decodeWindowsTaskXml(stdout);
    } catch {
      throw new Error("unexpected_windows_task:encoding");
    }
    const legacy = windowsRunnerTask(sid, node, storage, true);
    // Compare both exact actions, without ignoring identity or privilege.
    function match(actualRunLevel?: number) {
      const current = windowsRunnerTaskMismatch(
        decoded,
        task,
        sid,
        actualRunLevel,
      );
      const old = windowsRunnerTaskMismatch(
        decoded,
        legacy,
        sid,
        actualRunLevel,
      );
      return {
        mismatch:
          current === undefined || old === undefined ? undefined : current,
        isLegacy: old === undefined,
      };
    }
    let result = match();
    if (result.mismatch === "run-level") {
      // XML export can normalize or omit a default. Query the registered task's effective privilege.
      if (!/^[A-Za-z0-9.-]{1,140}$/.test(task.name))
        throw new Error("invalid_windows_task_name");
      const code =
        "$ErrorActionPreference='Stop';" +
        "$s=New-Object -ComObject 'Schedule.Service';$s.Connect();" +
        "$t=$s.GetFolder('\\').GetTask('" +
        task.name +
        "');" +
        "[Console]::Write([int]$t.Definition.Principal.RunLevel)";
      let effective: string;
      try {
        const { stdout } = await call(
          utility("WindowsPowerShell\\v1.0\\powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", code],
        );
        effective = stdout.trim();
      } catch {
        throw new Error("unexpected_windows_task:run-level-unavailable");
      }
      if (effective !== "0")
        throw new Error("unexpected_windows_task:run-level-not-limited");
      result = match(0);
    }
    if (result.mismatch)
      throw new Error("unexpected_windows_task:" + result.mismatch);
    return {
      ...task,
      isLegacy: result.isLegacy,
      restartConfigured: windowsRunnerHasRestartPolicy(decoded),
    };
  }
  async function control(node: string, action: "enable" | "disable" | "state") {
    const { stdout } = await call(node, [worker, heartbeat, action]);
    if (stdout.trim() === "enabled") return true;
    if (stdout.trim() === "disabled") return false;
    throw new Error("runner_state_unconfirmed");
  }
  async function heartbeatState(since: number) {
    try {
      const file = await lstat(heartbeat);
      if (!file.isFile() || file.isSymbolicLink() || file.size > 4096) return;
      const data = JSON.parse(await readFile(heartbeat, "utf8"));
      if (
        Number.isInteger(data.pid) &&
        data.pid > 0 &&
        Number.isSafeInteger(data.observedAt) &&
        data.observedAt >= since &&
        data.observedAt <= Date.now() &&
        Date.now() - data.observedAt < 4000 &&
        typeof data.accepting === "boolean" &&
        Number.isInteger(data.active)
      )
        return data.accepting ? ("running" as const) : ("draining" as const);
    } catch {
      return undefined;
    }
  }
  // Upgrade only a stopped owned worker. The scheduled task and its Node stay in place.
  async function prepareWorker() {
    const source = dirname(bundledWorker);
    const bundle = join(source, "windows-build-v1");
    const directBuild = await access(
      join(bundle, "hooshix-host-node-build.exe"),
    ).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    const files = runnerWorkerFiles(
      bundledWorker,
      worker,
      directBuild ? "win32" : "sync",
    );
    await prepareRunnerModuleDirectory(storage);
    const changed: {
      from: string;
      to: string;
      previous: Buffer | undefined;
    }[] = [];
    for (const [from, to] of files) {
      let previous: Buffer | undefined;
      try {
        const stat = await lstat(to);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
          throw new Error("unsafe_windows_runner_worker");
        previous = await readFile(to);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!previous?.equals(await readFile(from)))
        changed.push({ from, to, previous });
    }
    if (
      !directBuild &&
      !changed.length &&
      !(await runnerDependenciesChanged(bundledWorker, storage))
    )
      return;
    const installed = await inspect();
    if (
      installed.enabled ||
      installed.state !== "stopped" ||
      (await heartbeatState(Date.now() - 3_000))
    )
      throw new Error("windows_runner_still_draining");
    await installRunnerDependencies(bundledWorker, storage);
    if (directBuild) {
      const runtime = join(storage, "windows-build-v1");
      const scratch = join(storage, ".windows-build-" + randomUUID());
      try {
        let present = false;
        try {
          const stat = await lstat(runtime);
          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (await realpath(runtime)).toLowerCase() !== runtime.toLowerCase()
          )
            throw new Error("unsafe_windows_build_runtime");
          present = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!present) {
          await cp(bundle, scratch, {
            recursive: true,
            errorOnExist: true,
            force: false,
          });
          await access(join(scratch, "npm", "bin", "npm-cli.js"));
          await rename(scratch, runtime);
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }

    for (const { from, to, previous } of changed) {
      if (previous) {
        try {
          await copyFile(to, to + ".before-direct-build-v1", fs.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const temporary = to + "." + randomUUID();
      try {
        await copyFile(from, temporary, fs.COPYFILE_EXCL);
        await rename(temporary, to);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }

  async function enable(executable: string) {
    if (process.platform !== "win32") throw new Error("unsupported_platform");
    const realNode = await realpath(executable);
    const sid = await identity();
    const task = windowsRunnerTask(sid, realNode, storage);
    await access(realNode, fs.X_OK);
    const v = /^v(\d+)\.\d+\.\d+$/.exec(
      (await call(realNode, ["--version"])).stdout.trim(),
    );
    if (!v || Number(v[1]) < 24) throw new Error("unsupported_node");
    await mkdir(storage, { recursive: true, mode: 0o700 });
    const checkedStorage = await lstat(storage);
    if (
      !checkedStorage.isDirectory() ||
      checkedStorage.isSymbolicLink() ||
      (await realpath(storage)).toLowerCase() !== storage.toLowerCase()
    )
      throw new Error("unsafe_storage");
    const previous = await stateFile();
    const saveState = () =>
      writeFile(evidence, JSON.stringify({ sid, node: realNode }), {
        flag: "wx",
      });
    const recovered =
      !previous &&
      (await reconcileMissingWindowsRunnerState({
        status: () => taskStatus(task.name, true),
        verifyTask: () => ownTask(sid, realNode),
        hasHeartbeat: () => heartbeatState(0),
        verifyLauncher: prepareLauncher,
        saveState,
      }));
    if (previous || recovered) {
      if (previous && (previous.sid !== sid || previous.node !== realNode))
        throw new Error("unexpected_windows_task");
      const current = await ownTask(sid, realNode);
      await prepareLauncher();
      if (current.isLegacy || !current.restartConfigured) {
        // Upgrade only after the user has turned off the previous task.
        const observed = await inspect();
        if (
          observed.enabled ||
          observed.state !== "stopped" ||
          (await heartbeatState(0))
        )
          throw new Error("windows_runner_still_draining");
        const upgrade = join(storage, "task-upgrade.xml");
        await writeFile(
          upgrade,
          Buffer.from("﻿" + task.definition, "utf16le"),
          {
            flag: "wx",
          },
        );
        try {
          await tool("/Create", "/TN", task.name, "/XML", upgrade, "/F");
          const upgraded = await ownTask(sid, realNode);
          if (upgraded.isLegacy || !upgraded.restartConfigured)
            throw new Error("windows_runner_upgrade_unconfirmed");
        } finally {
          await unlink(upgrade);
        }
      }
    } else {
      const created: string[] = [];
      let registered = false;
      const config = join(storage, "task-definition.xml");
      try {
        await prepareLauncher();
        await prepareRunnerModuleDirectory(storage);
        await installRunnerDependencies(bundledWorker, storage);
        for (const [source, destination] of runnerWorkerFiles(
          bundledWorker,
          worker,
          "sync",
        )) {
          await copyFile(source, destination, fs.COPYFILE_EXCL);
          created.push(destination);
        }
        await writeFile(
          config,
          Buffer.from("\uFEFF" + task.definition, "utf16le"),
          { flag: "wx" },
        );
        created.push(config);
        // No /F: never replace an existing scheduled task that we do not own.
        await tool("/Create", "/TN", task.name, "/XML", config);
        registered = true;
        await ownTask(sid, realNode);
        await saveState();
      } catch (e) {
        try {
          if (registered) await tool("/Delete", "/TN", task.name, "/F");
        } catch {
          /* Leave an unrecognized task untouched. */
        }
        for (const file of created.reverse())
          await unlink(file).catch(() => undefined);
        throw e;
      }
    }
    await prepareWorker();
    await control(realNode, "enable");
    try {
      await tool("/Change", "/TN", task.name, "/Enable");
      const since = Date.now();
      if (!(await heartbeatState(since - 1000)))
        await tool("/Run", "/TN", task.name);
      for (let i = 0; i < 20; i++) {
        if (await heartbeatState(since)) return "running";
        await sleep(250);
      }
      throw new Error("runner_state_unconfirmed");
    } catch (e) {
      await control(realNode, "disable").catch(() => undefined);
      await tool("/Change", "/TN", task.name, "/Disable").catch(
        () => undefined,
      );
      throw e;
    }
  }
  async function disable() {
    if (process.platform !== "win32") throw new Error("unsupported_platform");
    const previous = await stateFile();
    if (!previous) return "not_installed";
    if (previous.sid !== (await identity()))
      throw new Error("unexpected_windows_task");
    const task = await ownTask(previous.sid, previous.node);
    await control(previous.node, "disable");
    await tool("/Change", "/TN", task.name, "/Disable");
    return "draining";
  }
  async function taskStatus(name: string, allowMissing = false) {
    const code = windowsRunnerTaskStatusScript(name);
    const { stdout } = await call(
      utility("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", code],
    );
    if (allowMissing && stdout.trim() === "missing") return undefined;
    const match = /^([01]):([0-4])$/.exec(stdout.trim());
    if (!match) throw new Error("unexpected_windows_task_status");
    return { enabled: match[1] === "1", state: Number(match[2]) };
  }
  async function inspect() {
    const previous = await stateFile();
    if (!previous) return { enabled: false, state: "stopped" } as const;
    const sid = await identity();
    if (previous.sid !== sid) throw new Error("unexpected_windows_task");
    const task = windowsRunnerTask(sid, previous.node, storage);
    const status = await taskStatus(task.name);
    if (!status) throw new Error("unexpected_windows_task_status");
    return {
      enabled: status.enabled,
      state:
        status.state === 4
          ? ((await heartbeatState(0)) ?? "unconfirmed")
          : "stopped",
    } as const;
  }
  async function installedNode() {
    const previous = await stateFile();
    if (!previous) return undefined;
    if (previous.sid !== (await identity()))
      throw new Error("unexpected_windows_task");
    await ownTask(previous.sid, previous.node);
    return previous.node;
  }
  let nextRecoveryAt = 0;
  async function recover() {
    if (Date.now() < nextRecoveryAt) return;
    nextRecoveryAt = Date.now() + 60_000;
    const previous = await stateFile();
    if (!previous || previous.sid !== (await identity())) return;
    const task = await ownTask(previous.sid, previous.node);
    if (!(await control(previous.node, "state"))) return;
    const status = await inspect();
    if (status.enabled && status.state === "stopped")
      await tool("/Run", "/TN", task.name);
  }
  return { enable, disable, inspect, installedNode, recover };
}
