import { createRunnerDeviceWorker } from "./runner/device-worker.cjs";
import { openBackgroundRunnerPreview } from "./background-runner-preview-store.cjs";
import { loadRunnerCredential } from "./background-runner-credential.cjs";
import {
  secureRunnerTransport,
  openRunnerSync,
} from "./background-runner-sync.cjs";
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, isAbsolute, basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

async function main() {
  const [destination, action, ...extra] = process.argv.slice(2);
  if (
    !destination ||
    !isAbsolute(destination) ||
    basename(destination) !== "heartbeat.json" ||
    extra.length ||
    (action && !["enable", "disable", "state"].includes(action))
  )
    throw new Error("invalid_runner_arguments");
  const root = dirname(destination);
  const control = await openBackgroundRunnerPreview(
    join(root, "runner-control.sqlite"),
  );
  try {
    if (action) {
      if (action !== "state") await control.setEnabled(action === "enable");
      console.log((await control.enabled()) ? "enabled" : "disabled");
      return;
    }
    const file = join(root, "runner-credential.json");
    let last = Number.NaN;
    let request: ReturnType<typeof secureRunnerTransport> | undefined;
    let pairedCredential: string | undefined;
    let pairedOrigin: string | undefined;
    let hubAuthorized: boolean | undefined;
    const connection = () =>
      pairedOrigin && pairedCredential
        ? { origin: pairedOrigin, credential: pairedCredential }
        : undefined;
    const terminal = createRunnerDeviceWorker(connection, root, "terminal");
    const files = createRunnerDeviceWorker(connection, root, "files");
    const project =
      process.platform === "linux"
        ? {
            approval: await import("./background-runner-project-grant.cjs"),
            profile: await import("./background-runner-project-profile.cjs"),
          }
        : undefined;
    const winRuntime = join(root, "windows-build-v1");
    const winCli = join(winRuntime, "npm", "bin", "npm-cli.js");
    const winLauncher = join(winRuntime, "hooshix-host-node-build.exe");
    const windows =
      process.platform === "win32" &&
      existsSync(winCli) &&
      existsSync(winLauncher)
        ? await import("./background-runner-windows-node-profile.cjs")
        : undefined;
    async function transport(route: "poll" | "report", body?: object) {
      const revision = statSync(file).mtimeMs;
      if (!request || revision !== last) {
        const { origin, credential } = await loadRunnerCredential(file);
        pairedCredential = credential;
        pairedOrigin = origin;
        hubAuthorized = undefined;
        request = secureRunnerTransport(
          origin,
          credential,
          Boolean(project || windows),
          (accepted) => {
            hubAuthorized = accepted;
          },
        );
        last = revision;
      }
      return request(route, body);
    }
    const runner = await openRunnerSync(
      join(root, "runner-state.sqlite"),
      transport,
      project
        ? async (input, signal) => {
            const credential = pairedCredential;
            const read = () =>
              credential &&
              project.approval.readNodeProjectApproval(root, input, credential);
            const initial = read();
            if (!initial)
              return {
                status: "failed",
                percent: 0,
                output: "Approve this project for background build in VS Code",
              };
            const current = () => {
              const latest = read();
              return Boolean(
                latest &&
                  latest.grant.root === initial.grant.root &&
                  latest.grant.inode === initial.grant.inode &&
                  latest.grant.device === initial.grant.device &&
                  latest.toolchain === initial.toolchain &&
                  latest.mode === initial.mode &&
                  latest.manifestHash === initial.manifestHash,
              );
            };
            const revoked = new AbortController();
            const timer = setInterval(() => {
              if (!current()) revoked.abort();
            }, 500);
            try {
              const job = {
                ...initial,
                signal: AbortSignal.any([signal, revoked.signal]),
                remainsApproved: current,
              };
              return job.mode === "direct-linux-v1"
                ? await project.profile.runDirectLinuxBuild(job)
                : await project.profile.runNodeBuildTest(job);
            } finally {
              clearInterval(timer);
            }
          }
        : windows
          ? async (input, signal) => {
              const credential = pairedCredential;
              const read = () =>
                credential &&
                windows.readWindowsBuildApproval(root, input, credential);
              const initial = read();
              if (!initial)
                return {
                  status: "failed",
                  percent: 0,
                  output:
                    "Approve this project for direct Windows build in VS Code",
                };
              const current = () => {
                const latest = read();
                return Boolean(
                  latest &&
                    latest.root === initial.root &&
                    latest.inode === initial.inode &&
                    latest.device === initial.device &&
                    latest.manifestHash === initial.manifestHash,
                );
              };
              const revoked = new AbortController();
              const timer = setInterval(() => {
                if (!current()) revoked.abort();
              }, 500);
              try {
                return await windows.runWindowsProjectBuild(
                  initial,
                  process.execPath,
                  winCli,
                  winLauncher,
                  AbortSignal.any([signal, revoked.signal]),
                  current,
                );
              } finally {
                clearInterval(timer);
              }
            }
          : undefined,
    );
    let stopping = false;
    const stop = () => {
      stopping = true;
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      let syncing: Promise<void> | undefined;
      let nextSync = 0;
      while (!stopping) {
        const accepting = await control.enabled();
        const active =
          (await runner.active()) + terminal.active() + files.active();
        terminal.tick(accepting);
        files.tick(accepting);
        // Keep syncing saved reports even when intake is switched off.
        if (!syncing && Date.now() >= nextSync)
          syncing = runner
            .sync(accepting)
            .catch(() => undefined)
            .finally(() => {
              nextSync = Date.now() + 2500;
              syncing = undefined;
            });
        const tmp = join(root, "heartbeat-" + process.pid + ".tmp");
        writeFileSync(
          tmp,
          JSON.stringify({
            pid: process.pid,
            observedAt: Date.now(),
            accepting,
            active,
            hubAuthorized,
          }),
          { mode: 0o600 },
        );
        try {
          renameSync(tmp, destination);
        } catch (error) {
          // A Windows reader can briefly hold the heartbeat open while the worker is healthy.
          const code = (error as NodeJS.ErrnoException).code;
          if (
            process.platform !== "win32" ||
            (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")
          )
            throw error;
        }
        if (!accepting && active === 0) {
          await syncing;
          break;
        }
        await runner.advanceProjectProfiles();
        await sleep(500);
      }
      await syncing;
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      await Promise.all([terminal.drain(), files.drain()]);
      await runner.stopProjectProfiles();
      await runner.close();
    }
  } finally {
    await control.close();
  }
}
main().catch(() => {
  console.error(
    "HooshiX Runner could not start or its storage is unavailable.",
  );
  process.exitCode = 1;
});
