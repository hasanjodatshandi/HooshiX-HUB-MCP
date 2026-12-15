import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [extension, mode] = process.argv.slice(2);
if (!extension || (mode !== "linux" && mode !== "win32"))
  throw new Error(
    "Usage: node scripts/verify-runner-worker.ts <staged extension> <linux|win32>",
  );

const require = createRequire(import.meta.url);
const modules = resolve(extension, "out/extension");
const {
  runnerWorkerFiles,
  prepareRunnerModuleDirectory,
  installRunnerDependencies,
} = require(
  join(modules, "runner/worker-files.cjs"),
) as typeof import("../src/extension/runner/worker-files.cts");

// Only copy files the real installer puts beside the service entry point.
const storage = await mkdtemp(join(tmpdir(), "hooshix-release-worker-"));
try {
  const source = join(modules, "background-runner-service.cjs");
  const worker = join(storage, "background-runner-agent.cjs");
  await prepareRunnerModuleDirectory(storage);
  await installRunnerDependencies(source, storage);
  for (const [from, to] of runnerWorkerFiles(source, worker, mode))
    await copyFile(from, to);
  const result = execFileSync(
    process.execPath,
    [worker, join(storage, "heartbeat.json"), "state"],
    { encoding: "utf8", timeout: 8000 },
  );
  if (result.trim() !== "disabled")
    throw new Error("Packaged Runner could not read its initial service state");
} finally {
  await rm(storage, { recursive: true, force: true });
}
