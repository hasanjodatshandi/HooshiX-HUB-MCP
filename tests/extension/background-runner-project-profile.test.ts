import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  makeNodeBuildGrant,
  runNodeBuildTest,
} from "../../out/extension/background-runner-project-profile.cjs";

test("the Node profile requires its original locally selected folder", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "hx-grant-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  const grant = await makeNodeBuildGrant(root);
  assert.ok(grant);
  const aborted = AbortSignal.abort();
  const stopped = await runNodeBuildTest({
    grant,
    toolchain: root,
    remainsApproved: () => true,
    signal: aborted,
  });
  assert.equal(stopped.status, "interrupted");
  await rename(root, join(parent, "old"));
  await mkdir(root);
  const replaced = await runNodeBuildTest({
    grant,
    toolchain: root,
    remainsApproved: () => true,
    signal: new AbortController().signal,
  });
  assert.equal(replaced.status, "failed");
  assert.match(replaced.output, /changed|platform/);
});

const toolchain = process.env.HOOSHIX_RUNNER_TEST_TOOLCHAIN;
test(
  "a headless Node profile builds and tests a real fixture without exposing script output",
  {
    timeout: 25_000,
    skip: process.platform !== "linux" || !toolchain,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hx-node-project-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "runner-profile-fixture",
        version: "1.0.0",
        scripts: {
          build: "node build.cjs",
          test: "node --test project.test.cjs",
        },
      }),
    );
    await writeFile(join(root, "input.txt"), "fixture-v1");
    await writeFile(
      join(root, "build.cjs"),
      `
const fs = require("node:fs");
const text = fs.readFileSync("input.txt", "utf8");
fs.writeFileSync("/tmp/fixture-build.txt", text.toUpperCase());
console.log("RAW_SCRIPT_OUTPUT_DO_NOT_UPLOAD");
`,
    );
    await writeFile(
      join(root, "project.test.cjs"),
      `
const assert=require("node:assert/strict");
const fs=require("node:fs");
assert.equal(fs.readFileSync("/tmp/fixture-build.txt","utf8"),"FIXTURE-V1");
`,
    );
    const grant = await makeNodeBuildGrant(root);
    assert.ok(grant);
    const args = {
      grant,
      toolchain: toolchain!,
      remainsApproved: () => true,
      signal: new AbortController().signal,
    };
    const { openRunnerSync } = await import(
      "../../out/extension/background-runner-sync.cjs"
    );
    const scratch = await mkdtemp(join(tmpdir(), "hx-node-project-queue-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const reports: Array<Record<string, unknown>> = [];
    const id = "e9eeef45-4396-451f-b131-51a6595dcb99";
    const input = {
      projectId: "f9eeef45-4396-451f-b131-51a6595dcb99",
      folderGrantId: "a9eeef45-4396-451f-b131-51a6595dcb99",
    };
    const runner = await openRunnerSync(
      join(scratch, "runner.db"),
      async (route, body) => {
        if (route === "poll")
          return {
            jobs: [
              { id, status: "queued", operation: "node_build_test_v1", input },
            ],
          };
        reports.push(body as Record<string, unknown>);
        return { ok: true };
      },
      async (spec, signal) => {
        assert.deepEqual(spec, input);
        return runNodeBuildTest({ ...args, signal });
      },
    );
    try {
      await runner.sync();
      await runner.advanceProjectProfiles();
      for (let i = 0; i < 100 && (await runner.active()); i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      await runner.sync();
      assert.deepEqual(
        reports.map(({ status, percent, output }) => ({
          status,
          percent,
          output,
        })),
        [
          {
            status: "running",
            percent: 0,
            output: "Accepted project build and test",
          },
          {
            status: "complete",
            percent: 100,
            output: "Project build and tests passed",
          },
        ],
      );
    } finally {
      await runner.stopProjectProfiles();
      await runner.close();
    }
    assert.equal(await readFile(join(root, "input.txt"), "utf8"), "fixture-v1");

    await writeFile(
      join(root, "build.cjs"),
      "require('node:fs').writeFileSync('input.txt','should not write');",
    );
    assert.equal((await runNodeBuildTest(args)).status, "failed");
    assert.equal(await readFile(join(root, "input.txt"), "utf8"), "fixture-v1");
  },
);

test("the Runner records a build once, survives reconnect, and does not replay an interrupted build", async (t) => {
  const { openRunnerSync } = await import(
    "../../out/extension/background-runner-sync.cjs"
  );
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "hx-runner-project-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = join(dir, "runner.db");
  const id = "e9eeef45-4396-451f-b131-51a6595dcb99";
  const interruptedId = "e9eeef45-4396-451f-b131-51a6595dcb98";
  const cancelId = "e9eeef45-4396-451f-b131-51a6595dcb97";
  const input = {
    projectId: "f9eeef45-4396-451f-b131-51a6595dcb99",
    folderGrantId: "a9eeef45-4396-451f-b131-51a6595dcb99",
  };
  const report: Array<Record<string, unknown>> = [];
  let offline = false,
    runs = 0,
    cancel = false;
  let ids = [id];
  const transport = async (route: "poll" | "report", body?: object) => {
    if (offline) throw Error("offline");
    if (route === "poll")
      return {
        jobs: ids.map((id) => ({
          id,
          status: "queued",
          operation: "node_build_test_v1",
          input,
          ...(cancel && id === cancelId ? { cancelRequested: true } : {}),
        })),
      };
    report.push(body as Record<string, unknown>);
    return { ok: true };
  };
  const runner = await openRunnerSync(
    sqlite,
    transport,
    async (spec, signal) => {
      assert.deepEqual(spec, input);
      runs++;
      if (runs === 2)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return signal.aborted
        ? { status: "interrupted", percent: 0, output: "Interrupted" }
        : {
            status: "complete",
            percent: 100,
            output: "Project build and tests passed",
          };
    },
  );
  await runner.sync();
  offline = true;
  await runner.advanceProjectProfiles();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(runner.sync(), /offline/);
  offline = false;
  await runner.sync();
  await runner.advanceProjectProfiles();
  assert.equal(runs, 1);
  assert.deepEqual(
    report.filter((row) => row.id === id).map((row) => row.status),
    ["running", "complete"],
  );
  ids = [cancelId];
  await runner.sync();
  await runner.advanceProjectProfiles();
  await new Promise((resolve) => setImmediate(resolve));
  cancel = true;
  await runner.sync();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.sync();
  assert.equal(runs, 2);
  assert.equal(
    report.findLast((row) => row.id === cancelId)?.status,
    "cancelled",
  );
  ids = [interruptedId];
  await runner.sync();
  await runner.stopProjectProfiles();
  await runner.close();
  // Simulate process loss after the durable start marker but before an exit report.
  const db = new DatabaseSync(sqlite);
  db.prepare("UPDATE runner_local_profiles SET started=1 WHERE id=?").run(
    interruptedId,
  );
  db.close();
  const recovered = await openRunnerSync(sqlite, transport, async () =>
    assert.fail("Do not replay"),
  );
  try {
    await recovered.advanceProjectProfiles();
    await recovered.sync();
    assert.equal(
      report.findLast((row) => row.id === interruptedId)?.status,
      "interrupted",
    );
  } finally {
    await recovered.close();
  }
});

import {
  inspectDirectLinuxManifest,
  runDirectLinuxBuild,
} from "../../out/extension/background-runner-project-profile.cjs";

test(
  "the direct Linux profile writes to the approved project and refuses changed scripts",
  {
    timeout: 25_000,
    skip:
      process.platform !== "linux" || !toolchain || process.getuid?.() === 0,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hx-direct-linux-project-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const manifest = join(root, "package.json");
    const config = {
      name: "direct-linux-fixture",
      version: "1.0.0",
      scripts: { build: "node build.cjs", test: "node --test verify.cjs" },
    };
    await writeFile(manifest, JSON.stringify(config));
    await writeFile(
      join(root, "build.cjs"),
      'require("node:fs").writeFileSync("direct-built.txt","project-root");',
    );
    await writeFile(
      join(root, "verify.cjs"),
      'require("node:assert/strict").equal(require("node:fs").readFileSync("direct-built.txt","utf8"),"project-root");',
    );
    const grant = await makeNodeBuildGrant(root);
    const manifestHash = await inspectDirectLinuxManifest(root);
    assert.ok(grant && manifestHash);
    const input = {
      grant,
      manifestHash,
      toolchain: toolchain!,
      remainsApproved: () => true,
      signal: new AbortController().signal,
    };
    assert.equal((await runDirectLinuxBuild(input)).status, "complete");
    assert.equal(
      await readFile(join(root, "direct-built.txt"), "utf8"),
      "project-root",
    );
    config.scripts.build = "node changed.cjs";
    await writeFile(manifest, JSON.stringify(config));
    const changed = await runDirectLinuxBuild(input);
    assert.equal(changed.status, "failed");
    assert.match(changed.output, /approve the project again/);
  },
);
