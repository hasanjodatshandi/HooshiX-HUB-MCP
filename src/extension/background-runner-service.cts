import { openBackgroundRunnerPreview } from "./background-runner-preview-store.cjs";
import { loadRunnerCredential } from "./background-runner-credential.cjs";
import {
  secureRunnerTransport,
  openRunnerSync,
} from "./background-runner-sync.cjs";
import { renameSync, statSync, writeFileSync } from "node:fs";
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
  const control = openBackgroundRunnerPreview(
    join(root, "runner-control.sqlite"),
  );
  try {
    if (action) {
      if (action !== "state") control.setEnabled(action === "enable");
      console.log(control.enabled() ? "enabled" : "disabled");
      return;
    }
    const file = join(root, "runner-credential.json");
    let last = Number.NaN;
    let request: ReturnType<typeof secureRunnerTransport> | undefined;
    async function transport(route: "poll" | "report", body?: object) {
      const revision = statSync(file).mtimeMs;
      if (!request || revision !== last) {
        const { origin, credential } = await loadRunnerCredential(file);
        request = secureRunnerTransport(origin, credential);
        last = revision;
      }
      return request(route, body);
    }
    const runner = openRunnerSync(join(root, "runner-state.sqlite"), transport);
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
        const accepting = control.enabled();
        const active = runner.active();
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
          }),
          { mode: 0o600 },
        );
        renameSync(tmp, destination);
        if (!accepting && active === 0) {
          await syncing;
          break;
        }
        runner.advanceBundledValidation();
        await sleep(500);
      }
      await syncing;
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      runner.close();
    }
  } finally {
    control.close();
  }
}
main().catch(() => {
  console.error(
    "HooshiX Runner could not start or its storage is unavailable.",
  );
  process.exitCode = 1;
});
