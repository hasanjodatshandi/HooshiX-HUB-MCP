import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { openDeviceJobStore } from "../../out/server/device-job-store.js";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";
import { digest, projectDeviceId } from "../../out/server/devices/domain.js";

test("the paired sidebar manages owned projects, notes and finished job history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-sidebar-"));
  const projects = await openProjectStore(join(dir, "projects.sqlite"));
  const journal = await openDeviceJobStore(join(dir, "jobs.sqlite"));
  let ledger: Awaited<ReturnType<typeof openRunnerLedger>>;
  const hub = createHub(
    { owner: "owner-key", other: "other-key" },
    {
      bindProjectFolder: projects.workspaces.bind,
      sidebarProjects: projects,
      listDeviceProjects: (owner, cursor, device) =>
        projects.list(owner, "", cursor, "active", device),
      jobStore: journal,
      enableTerminal: true,
      createBackgroundRunner: async (active) =>
        (ledger = await openRunnerLedger(
          join(dir, "runner.sqlite"),
          active,
          () => true,
        )),
      verifyPairToken: async (proof) =>
        proof === "owner" || proof === "other" ? proof : null,
    },
  );
  const origin = await hub.listen();
  t.after(async () => {
    await hub.close();
    await projects.close();
    await rm(dir, { recursive: true, force: true });
  });
  function post(path: string, token: string, body?: object) {
    return fetch(origin + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(3000),
    });
  }
  const owner = (await (await post("/pair/oauth", "owner")).json())
    .deviceToken as string;
  const other = (await (await post("/pair/oauth", "other")).json())
    .deviceToken as string;
  const secondDevice = randomBytes(32).toString("base64url");
  assert.equal(
    (
      await post("/pair/oauth", "owner", {
        deviceKey: secondDevice,
        deviceName: "Second device",
      })
    ).status,
    200,
  );
  const action = (body: object, key = owner) =>
    post("/project-folders/bind", key, body);
  const create = {
    action: "create_project",
    name: "Sidebar QA",
    goal: "Fixture",
    requestId: randomUUID(),
  };
  const initial = await action(create);
  assert.equal(initial.status, 200);
  const {
    project: { id: projectId },
  } = await initial.json();
  assert.match(projectId, /^[0-9a-f-]{36}$/);
  assert.equal((await (await action(create)).json()).project.id, projectId);
  const scopedProjects = { action: "list", scope: "device" };
  assert.deepEqual((await (await action(scopedProjects)).json()).projects, [
    { id: projectId, name: "Sidebar QA" },
  ]);
  assert.equal(await projects.workspaces.get("owner", projectId), undefined);
  assert.ok(
    await projects.workspaces.bind("owner", {
      projectId,
      deviceBindingId: projectDeviceId(digest(owner)),
      folderGrantId: randomUUID(),
    }),
  );
  assert.deepEqual((await (await action(scopedProjects)).json()).projects, [
    { id: projectId, name: "Sidebar QA" },
  ]);
  assert.deepEqual(
    (await (await action(scopedProjects, secondDevice)).json()).projects,
    [],
  );
  assert.deepEqual(
    (await (await action({ action: "list" }, secondDevice)).json()).projects,
    [{ id: projectId, name: "Sidebar QA" }],
  );
  const rename = {
    action: "rename_project",
    projectId,
    name: "Renamed",
    requestId: randomUUID(),
  };
  assert.equal((await action(rename, other)).status, 404);
  assert.equal((await action(rename)).status, 200);
  assert.equal((await projects.get("owner", projectId))?.name, "Renamed");
  const add = await action({
    action: "create_memory",
    projectId,
    title: "Test",
    content: "متن آزمایشی",
    requestId: randomUUID(),
  });
  assert.equal(add.status, 200);
  const notes = await projects.memories.list("owner", projectId);
  assert.equal(notes.kind, "ok");
  if (notes.kind !== "ok") return;
  const memoryId = notes.memories[0]!.id;
  assert.equal(
    (
      await action({
        action: "delete_memory",
        projectId,
        memoryId,
        requestId: randomUUID(),
      })
    ).status,
    200,
  );
  assert.equal(
    await projects.memories.get("owner", projectId, memoryId),
    undefined,
  );

  assert.equal((await post("/poll", owner)).status, 200);
  const queued = await hub.submitBackgroundCommand!("owner", {
    command: "printf x",
    device_id: projectDeviceId(digest(owner)),
  });
  assert.ok(queued && "jobId" in queued);
  const list = { action: "list_jobs", source: "device" };
  const remove = {
    action: "delete_job",
    source: "device",
    jobId: queued.jobId,
  };
  assert.equal((await (await action(list)).json()).jobs[0].status, "queued");
  assert.equal((await action(remove)).status, 409);
  assert.equal(
    (await (await post("/jobs/next", owner)).json()).job.id,
    queued.jobId,
  );
  assert.equal(
    (
      await post("/jobs/result", owner, {
        id: queued.jobId,
        stdout: "x",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        truncated: false,
      })
    ).status,
    200,
  );
  assert.equal((await action(remove, other)).status, 409);
  assert.deepEqual((await (await action(list, secondDevice)).json()).jobs, []);
  assert.equal((await action(remove, secondDevice)).status, 409);
  assert.ok(await hub.backgroundJobResult!("owner", queued.jobId));
  assert.equal((await action(remove)).status, 200);
  assert.deepEqual((await (await action(list)).json()).jobs, []);

  const keyHash = digest(owner);
  const token = (await ledger!.issue("owner", keyHash))!;
  const runnerJob = (await ledger!.submit(
    "owner",
    keyHash,
    "sidebar-build",
    "node_build_test_v1",
    { projectId, folderGrantId: randomUUID() },
  ))!;
  const runnerRemove = {
    action: "delete_job",
    source: "runner",
    jobId: runnerJob.id,
  };
  assert.equal((await action(runnerRemove)).status, 409);
  await ledger!.report(token, runnerJob.id, {
    status: "running",
    seq: 1,
    output: "working",
    percent: 0,
  });
  await ledger!.report(token, runnerJob.id, {
    status: "complete",
    seq: 2,
    output: "done",
    percent: 100,
  });
  assert.equal(
    (await (await action({ action: "list_jobs", source: "runner" })).json())
      .jobs[0].jobId,
    runnerJob.id,
  );
  assert.equal((await action(runnerRemove, other)).status, 409);
  assert.deepEqual(
    (
      await (
        await action({ action: "list_jobs", source: "runner" }, secondDevice)
      ).json()
    ).jobs,
    [],
  );
  assert.equal((await action(runnerRemove, secondDevice)).status, 409);
  assert.ok(await ledger!.result("owner", runnerJob.id));
  assert.equal((await action(runnerRemove)).status, 200);
  assert.equal(await ledger!.logs("owner", runnerJob.id, 10), undefined);

  const removeProject = {
    action: "delete_project",
    projectId,
    name: "Renamed",
    requestId: randomUUID(),
    archiveRequestId: randomUUID(),
  };
  assert.equal(
    (await action({ ...removeProject, name: "Old name" })).status,
    409,
  );
  assert.equal((await action(removeProject)).status, 200);
  assert.equal(await projects.get("owner", projectId), undefined);
});
