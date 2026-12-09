import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBackgroundRunnerPreview } from "./background-runner-preview-store.cjs";

// Runs only fixed preview work. It accepts no commands, file paths, or external network traffic.
const destination = process.argv[2] ?? "";
const args = process.argv.slice(3);
if (
  !destination ||
  args.length > 1 ||
  (args[0] !== undefined && !["enable", "disable", "state"].includes(args[0]))
) {
  throw new Error("invalid_preview_arguments");
}
const store = openBackgroundRunnerPreview(
  join(dirname(destination), "preview-jobs.sqlite"),
);
if (args[0] !== undefined) {
  try {
    if (args[0] !== "state") store.setEnabled(args[0] === "enable");
    console.log(store.enabled() ? "enabled" : "disabled");
  } finally {
    store.close();
  }
} else {
  store.recover();

  function publishHeartbeat() {
    const { accepting, active } = store.tick();
    const temporary = destination + "." + process.pid + ".tmp";
    writeFileSync(
      temporary,
      JSON.stringify({
        pid: process.pid,
        observedAt: Date.now(),
        accepting,
        active,
      }),
      { mode: 0o600 },
    );
    renameSync(temporary, destination);
    return accepting || active > 0;
  }
  const keepAlive = publishHeartbeat();
  if (keepAlive) {
    const timer = setInterval(() => {
      if (!publishHeartbeat()) {
        clearInterval(timer);
        store.close();
      }
    }, 500);
  } else {
    store.close();
  }
}
