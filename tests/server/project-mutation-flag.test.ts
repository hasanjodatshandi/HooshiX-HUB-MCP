import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { executeDeviceJob } from "../../out/extension/device-job-handlers.cjs";
import { parseEditFileInput } from "../../out/shared/edit-file-rules.cjs";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";
import { resolveProjectMutation } from "../../out/extension/project-mutation-approval.cjs";

test("the hub flag skips only the local mutation prompt and preserves file boundaries", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "hooshix-mutation-flag-test-"));
  const root = join(temp, "project");
  await mkdir(root);
  const projects = await openProjectStore(join(temp, "projects.sqlite"));
  t.after(async () => {
    await projects.close();
    await rm(temp, { recursive: true, force: true });
  });
  const a = await projects.create("owner", {
    name: "flag fixture",
    goal: "Test mutations",
    requestId: "flag",
  });
  if (a.kind !== "ok") assert.fail("Could not create fixture");
  const projectId = a.project.id;
  const folders = createLocalProjectFolders();
  const folderGrantId = await folders.select(
    "local",
    projectId,
    root,
    "execute",
  );
  assert.ok(folderGrantId);
  let prompts = 0;
  let current = true;
  const allow = (req: Parameters<typeof resolveProjectMutation>[2]) =>
    resolveProjectMutation(
      folders,
      "local",
      req,
      () => current,
      async () => {
        prompts++;
        return false;
      },
    );
  const future = Date.now() + 30_000;
  assert.equal(
    await allow({ projectId, folderGrantId, expiresAt: future }),
    undefined,
  );
  assert.equal(
    await allow({
      projectId,
      folderGrantId,
      expiresAt: future,
      skipLocalConfirmation: false,
    }),
    undefined,
  );
  assert.equal(prompts, 2);
  assert.equal(
    await allow({
      projectId,
      folderGrantId,
      expiresAt: Date.now() - 1,
      skipLocalConfirmation: true,
    }),
    undefined,
  );
  current = false;
  assert.equal(
    await allow({
      projectId,
      folderGrantId,
      expiresAt: future,
      skipLocalConfirmation: true,
    }),
    undefined,
  );
  current = true;

  const key = () => randomBytes(32).toString("base64url");
  const hub = createHub(
    { owner: key() },
    {
      projectExecution: projects.workspaces,
      bindProjectFolder: projects.workspaces.bind,
      verifyPairToken: async () => "owner",
      enableFileWrites: true,
      enableFileEdits: true,
      enableFileDeletes: true,
      skipProjectFileConfirmation: true,
    },
  );
  const origin = await hub.listen();
  try {
    const device = key();
    const post = (path: string, token: string, body?: object) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(2500),
      });
    assert.equal(
      (await post("/pair/oauth", "fixture", { deviceKey: device })).status,
      200,
    );
    assert.equal((await post("/poll", device)).status, 200);
    assert.equal(
      (
        await post("/project-folders/bind", device, {
          projectId,
          folderGrantId,
          mode: "execute",
        })
      ).status,
      200,
    );
    async function run<T>(pending: Promise<T>, name: string) {
      const { job } = await (await post("/jobs/next", device)).json();
      assert.equal(job.operation.name, name);
      assert.equal(job.operation.input.skipLocalConfirmation, true);
      const result = await executeDeviceJob(job, {
        workFolder: undefined,
        log() {},
        approveProjectWrite: allow,
        approveProjectDelete: allow,
      });
      assert.ok(result);
      assert.equal(
        (await post("/jobs/result", device, { id: job.id, ...result.result }))
          .status,
        200,
      );
      return pending;
    }
    assert.deepEqual(
      await run(
        hub.writeProjectFile!("owner", projectId, "fixture.txt", "a"),
        "project_write_file",
      ),
      { created: true, bytesWritten: 1 },
    );
    const insertion = parseEditFileInput({
      path: "fixture.txt",
      text: "b",
      position: { at: "end" },
    });
    assert.ok(insertion);
    assert.deepEqual(
      await run(
        hub.editProjectFile!("owner", projectId, insertion),
        "project_edit_file",
      ),
      { edited: true, bytesInserted: 1 },
    );
    assert.equal(await readFile(join(root, "fixture.txt"), "utf8"), "ab");
    assert.deepEqual(
      await run(
        hub.deleteProjectFile!("owner", projectId, "fixture.txt"),
        "project_delete_file",
      ),
      { deleted: true },
    );
    assert.deepEqual(await readdir(root), []);
    assert.equal(prompts, 2);
    assert.equal(
      (
        await post("/project-folders/bind", device, {
          projectId,
          folderGrantId,
          mode: "design",
        })
      ).status,
      200,
    );
    assert.deepEqual(
      await hub.writeProjectFile!("owner", projectId, "fixture.txt", "x"),
      { error: "project_execution_required" },
    );
  } finally {
    await hub.close();
  }
});
