import { setTimeout as sleep } from "node:timers/promises";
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
async function main() {
  const store = await openBackgroundRunnerPreview(
    join(dirname(destination), "preview-jobs.sqlite"),
  );
  try {
    if (args[0] !== undefined) {
      if (args[0] !== "state") await store.setEnabled(args[0] === "enable");
      console.log((await store.enabled()) ? "enabled" : "disabled");
      return;
    }
    await store.recover();
    while (true) {
      const { accepting, active } = await store.tick();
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
      if (!accepting && active === 0) break;
      await sleep(500);
    }
  } finally {
    await store.close();
  }
}

main().catch(() => {
  console.error(
    "HooshiX Runner preview could not start or its storage is unavailable.",
  );
  process.exitCode = 1;
});
