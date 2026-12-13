import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { createDeviceJobs } from "../../out/server/device-jobs.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";
import { executeDeviceJob } from "../../out/extension/device-job-handlers.cjs";
import {
  parseProjectPathInput,
  projectPathJobName,
} from "../../out/shared/project-path-rules.cjs";
import { makeFixtureRpc } from "./final-project-file-mcp-fixture.ts";

test("path jobs use a capability lane distinct from legacy and patch clients", async () => {
  const jobs = createDeviceJobs();
  const controller = new AbortController();
  try {
    const old = jobs.next("device", controller.signal);
    const patch = jobs.next("device", controller.signal, "patch");
    assert.equal(jobs.pathReady("device"), false);
    const next = jobs.next("device", controller.signal, "path");
    assert.equal(jobs.pathReady("device"), true);
    const pending = jobs.run("device", {
      name: projectPathJobName,
      input: {},
      parseResult: (v) => v as { applied: boolean },
    });
    const job = await next;
    assert.equal(job?.operation.name, projectPathJobName);
    controller.abort();
    assert.equal(await old, undefined);
    assert.equal(await patch, undefined);
    assert.equal(
      await jobs.complete("device", job!.id, { applied: true }),
      true,
    );
    assert.deepEqual(await pending, { applied: true });
  } finally {
    controller.abort();
    await jobs.close();
  }
});

test("a Runner blocked by an active editor does not mark its path lane ready", async () => {
  const jobs = createDeviceJobs();
  const controller = new AbortController();
  const runner = {
    executor: "runner",
    files: true,
    workFolder: true,
    canClaim: () => false,
  };
  try {
    assert.equal(
      await jobs.next("device", controller.signal, "path", runner),
      undefined,
    );
    assert.equal(jobs.pathReady("device"), false);
    await jobs.next("device", controller.signal, "path", {
      ...runner,
      canClaim: () => true,
    });
    assert.equal(jobs.pathReady("device"), true);
  } finally {
    controller.abort();
    await jobs.close();
  }
});

const nativePathHelper =
  "out/extension/native/hooshix-native-file-writer" +
  (process.platform === "win32" ? ".exe" : "");

test(
  "native path helper creates folders and moves without replacing files",
  {
    timeout: 8000,
    skip:
      !["linux", "win32"].includes(process.platform) ||
      !existsSync(nativePathHelper),
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-native-path-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const run = async (operation: string, path: string, dest = "") => {
      const child = spawn(
        nativePathHelper,
        [
          "path-op",
          operation,
          root,
          path,
          dest,
          ".hooshix-path-" + randomBytes(16).toString("hex"),
          String(Date.now() + 3000),
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      const closed = once(child, "close");
      t.after(() => child.kill());
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const first = (await lines.next()).value;
      child.stdin.end(first === "READY" ? "COMMIT\n" : undefined);
      const status = first === "READY" ? (await lines.next()).value : first;
      assert.equal((await closed)[0], 0);
      return status;
    };
    assert.equal(await run("mkdir", "child"), "APPLIED");
    await writeFile(join(root, "first.txt"), "source");
    await writeFile(join(root, "kept.txt"), "existing");
    assert.equal(await run("rename_file", "first.txt", "kept.txt"), "EXISTS");
    assert.equal(await readFile(join(root, "kept.txt"), "utf8"), "existing");
    assert.equal(
      await run("rename_file", "first.txt", "renamed.txt"),
      "APPLIED",
    );
    assert.equal(
      await run("move_file", "renamed.txt", "child/moved.txt"),
      "APPLIED",
    );
    assert.equal(
      await run("move_directory", "child", "moved-child"),
      "APPLIED",
    );
    assert.equal(
      await readFile(join(root, "moved-child", "moved.txt"), "utf8"),
      "source",
    );
    assert.equal(await run("rmdir_tree", "moved-child"), "APPLIED");
  },
);

test(
  "phase four runs through local MCP, authenticated hub and extension handler",
  {
    timeout: 15_000,
    skip:
      process.platform !== "linux" ||
      !existsSync("out/extension/native/hooshix-native-file-writer"),
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "hooshix-path-fixture-"));
    const root = join(dir, "project");
    const outside = join(dir, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(root, "first.txt"), "fixture");
    await writeFile(join(outside, "other.txt"), "outside");
    await symlink(outside, join(root, "link"));
    const store = await openProjectStore(join(dir, "projects.sqlite"));
    const project = await store.create("owner", {
      name: "Path tests",
      goal: "Fixture",
      requestId: "path-fixture",
    });
    if (project.kind !== "ok") assert.fail("Cannot create fixture");
    const projectId = project.project.id;
    const folders = createLocalProjectFolders();
    const folderGrantId = await folders.select(
      "local",
      projectId,
      root,
      "execute",
    );
    assert.ok(folderGrantId);
    const key = () => randomBytes(32).toString("base64url");
    const hub = createHub(
      { owner: key() },
      {
        verifyPairToken: async (proof) =>
          proof === "test-pair" ? "owner" : null,
        bindProjectFolder: store.workspaces.bind,
        projectExecution: store.workspaces,
        enableFileWrites: true,
        enableFileDeletes: true,
        enableFileReads: true,
      },
    );
    const origin = await hub.listen();
    t.after(async () => {
      await hub.close();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    });
    const token = key();
    function post(
      path: string,
      credential: string,
      body?: object,
      lane?: string,
      timeout = 1000,
    ) {
      return fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + credential,
          ...(body ? { "content-type": "application/json" } : {}),
          ...(lane ? { "x-hooshix-job-lane": lane } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    }
    assert.equal(
      (await post("/pair/oauth", "test-pair", { deviceKey: token })).status,
      200,
    );
    assert.equal((await post("/poll", token)).status, 200);
    assert.equal(
      (
        await post("/project-folders/bind", token, {
          projectId,
          folderGrantId,
          mode: "execute",
        })
      ).status,
      200,
    );
    assert.deepEqual(
      await hub.runProjectPathOperation!("owner", projectId, {
        kind: "mkdir",
        path: "sub",
      }),
      { error: "device_unavailable" },
    );
    assert.deepEqual(
      await hub.runProjectPathOperation!("other", projectId, {
        kind: "mkdir",
        path: "sub",
      }),
      { error: "project_execution_required" },
    );
    await assert.rejects(
      post("/jobs/patch-next", token, undefined, "path-v1", 200),
      { name: "TimeoutError" },
    );
    const mcp = await makeFixtureRpc({ services: { projects: store, hub } });
    t.after(mcp.close);
    const readonly = await mcp.call(
      "project_create_directory",
      { projectId, path: "denied" },
      "readonly",
    );
    assert.match(
      readonly.error,
      /tool_unavailable|Tool project_create_directory not found/,
    );
    let prompts = 0;
    async function run(
      name: string,
      path: string,
      to?: string,
      approved = true,
      revoke = false,
      recursive = false,
    ) {
      const pending = mcp.call(name, {
        projectId,
        path,
        ...(to ? { to } : {}),
        ...(recursive ? { recursive } : {}),
      });
      void pending.catch(() => {});
      const next = await (
        await post("/jobs/patch-next", token, undefined, "path-v1")
      ).json();
      assert.equal(next.job.operation.name, projectPathJobName);
      const copyReceipt =
        name === "project_copy_file" ? await pending : undefined;
      if (copyReceipt) {
        assert.equal(copyReceipt.jobId, next.job.id);
        assert.ok(["queued", "running"].includes(copyReceipt.status));
        const running = await mcp.call(name, {
          projectId,
          jobId: copyReceipt.jobId,
        });
        assert.deepEqual(running, {
          jobId: copyReceipt.jobId,
          status: "running",
        });
        assert.deepEqual(
          await hub.runProjectPathOperation!("other", projectId, {
            jobId: copyReceipt.jobId,
          }),
          { error: "project_execution_required" },
        );
      }
      let checks = 0;
      const ran = await executeDeviceJob(next.job, {
        workFolder: undefined,
        log() {
          assert.fail("Paths must not be logged");
        },
        async approveProjectPath(request) {
          prompts++;
          assert.equal(request.path, path);
          if (recursive) assert.equal(request.kind, "rmdir_tree");
          assert.equal(request.to, to);
          assert.equal(request.projectId, projectId);
          assert.equal(request.folderGrantId, folderGrantId);
          if (!approved) return undefined;
          return {
            root: (await folders.resolve(
              "local",
              request.projectId,
              request.folderGrantId,
            ))!,
            canWrite: () =>
              folders.canExecute(
                "local",
                request.projectId,
                request.folderGrantId,
              ) &&
              (!revoke || ++checks < 3),
          };
        },
      });
      assert.ok(ran);
      assert.equal(
        (await post("/jobs/result", token, { id: next.job.id, ...ran.result }))
          .status,
        200,
      );
      return copyReceipt
        ? mcp.call(name, { projectId, jobId: copyReceipt.jobId })
        : pending;
    }
    assert.deepEqual(
      await run("project_create_directory", "sub", undefined, false),
      { error: "approval_denied" },
    );
    assert.deepEqual(
      await run("project_create_directory", "sub", undefined, true, true),
      { error: "approval_denied" },
    );
    assert.equal(existsSync(join(root, "sub")), false);
    assert.deepEqual(await run("project_create_directory", "sub"), {
      applied: true,
    });
    assert.deepEqual(await run("project_create_directory", "sub"), {
      error: "destination_exists",
    });
    assert.deepEqual(
      await run("project_copy_file", "first.txt", "sub/copied.txt"),
      { applied: true },
    );
    assert.equal(await readFile(join(root, "first.txt"), "utf8"), "fixture");
    const large = Buffer.alloc(20 * 1024 * 1024 + 17, 0x6a);
    await writeFile(join(root, "large.dat"), large);
    try {
      assert.deepEqual(
        await run("project_copy_file", "large.dat", "large-copy.dat"),
        { applied: true },
      );
      assert.ok((await readFile(join(root, "large-copy.dat"))).equals(large));
    } finally {
      await rm(join(root, "large.dat"), { force: true });
      await rm(join(root, "large-copy.dat"), { force: true });
    }
    await writeFile(join(root, "sub", "copied.txt"), "preserve");
    assert.deepEqual(
      await run("project_copy_file", "first.txt", "sub/copied.txt"),
      { error: "destination_exists" },
    );
    assert.deepEqual(
      await run("project_move_file", "first.txt", "sub/copied.txt"),
      { error: "destination_exists" },
    );
    assert.equal(
      await readFile(join(root, "sub", "copied.txt"), "utf8"),
      "preserve",
    );
    assert.deepEqual(
      await run("project_move_file", "first.txt", "sub/moved.txt"),
      { applied: true },
    );
    assert.equal(existsSync(join(root, "first.txt")), false);
    assert.deepEqual(
      await run("project_rename_file", "sub/moved.txt", "sub/renamed.txt"),
      { applied: true },
    );
    assert.deepEqual(await run("project_move_directory", "sub", "new"), {
      applied: true,
    });
    assert.deepEqual((await readdir(join(root, "new"))).sort(), [
      "copied.txt",
      "renamed.txt",
    ]);
    assert.deepEqual(await run("project_delete_directory", "new"), {
      error: "directory_not_empty",
    });
    assert.deepEqual(
      await run(
        "project_delete_directory",
        "new",
        undefined,
        false,
        false,
        true,
      ),
      { error: "approval_denied" },
    );
    assert.equal(
      await readFile(join(root, "new", "copied.txt"), "utf8"),
      "preserve",
    );
    await mkdir(join(root, "new", "nested"));
    await writeFile(join(root, "new", "nested", "deep.txt"), "nested fixture");
    await symlink(outside, join(root, "new", "outside-link"), "dir");
    assert.deepEqual(
      await run(
        "project_delete_directory",
        "new",
        undefined,
        true,
        false,
        true,
      ),
      { error: "path_unavailable" },
    );
    assert.equal(
      await readFile(join(root, "new", "nested", "deep.txt"), "utf8"),
      "nested fixture",
    );
    assert.equal(await readFile(join(outside, "other.txt"), "utf8"), "outside");
    await rm(join(root, "new", "outside-link"));
    assert.deepEqual(
      await run(
        "project_delete_directory",
        "new",
        undefined,
        true,
        false,
        true,
      ),
      { applied: true },
    );
    assert.equal(existsSync(join(root, "new")), false);
    assert.deepEqual(await run("project_create_directory", "empty"), {
      applied: true,
    });
    assert.deepEqual(await run("project_delete_directory", "empty"), {
      applied: true,
    });
    assert.equal(existsSync(join(root, "empty")), false);
    assert.deepEqual(
      await run("project_copy_file", "link/other.txt", "copied.txt"),
      { error: "path_unavailable" },
    );
    assert.equal(existsSync(join(root, "copied.txt")), false);
    const count = prompts;
    assert.deepEqual(
      await mcp.call("project_move_directory", {
        projectId,
        path: "new",
        to: "new/nested",
      }),
      { error: "invalid_input" },
    );
    assert.deepEqual(
      await mcp.call("project_create_directory", {
        projectId,
        path: "../outside/bad",
      }),
      { error: "invalid_input" },
    );
    assert.equal(prompts, count);
    assert.equal(await readFile(join(outside, "other.txt"), "utf8"), "outside");
    assert.equal(
      parseProjectPathInput({
        kind: "rename_file",
        path: "a.txt",
        to: "new/b.txt",
      }),
      undefined,
    );
  },
);

test(
  "the native helper never clobbers a destination created after READY",
  {
    timeout: 5000,
    skip:
      process.platform !== "linux" ||
      !existsSync("out/extension/native/hooshix-native-file-writer"),
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-path-race-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "source.txt"), "original");
    for (const kind of ["copy_file", "move_file"]) {
      const target = kind + ".txt";
      const child = spawn(
        "out/extension/native/hooshix-native-file-writer",
        [
          "path-op",
          kind,
          root,
          "source.txt",
          target,
          ".hooshix-path-" + randomBytes(16).toString("hex"),
          String(Date.now() + 3000),
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      const closed = once(child, "close");
      t.after(() => {
        child.kill();
      });
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      assert.equal((await lines.next()).value, "READY");
      await writeFile(join(root, target), "created concurrently");
      child.stdin.end("COMMIT\n");
      assert.equal((await lines.next()).value, "EXISTS");
      assert.equal((await closed)[0], 0);
      assert.equal(
        await readFile(join(root, target), "utf8"),
        "created concurrently",
      );
      assert.equal(
        await readFile(join(root, "source.txt"), "utf8"),
        "original",
      );
    }
  },
);
