import { z } from "zod/v4";
import { digest, projectDeviceId } from "../../out/server/devices/domain.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHub } from "../../out/server/hub.js";
import { openDeviceStore } from "../../out/server/device-store.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { createTestPairAuth } from "./local-device-fixture.ts";

test("دو حساب جدا می‌مانند و اتصال پس از راه‌اندازی دوباره با heartbeat برمی‌گردد", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-typed-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accounts = {
    owner: randomBytes(32).toString("base64url"),
    second: randomBytes(32).toString("base64url"),
  };
  const auth = await createTestPairAuth();
  const deviceFile = join(dir, "devices.json");
  const originals = openDeviceStore(deviceFile, Object.keys(accounts), {
    initialize: true,
  });
  const first = createHub(accounts, {
    deviceStore: originals,
    freshStatusMs: 6500,
    verifyPairToken: auth.verifyPairToken,
    heartbeatTtl: 18000,
  });
  let origin = await first.listen();
  const post = async (path: string, bearer: string) =>
    fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + bearer },
    });
  const paired = await (
    await post("/pair/oauth", await auth.tokenFor("second"))
  ).json();
  assert.equal((await post("/poll", paired.deviceToken)).status, 200);
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "ready",
  );
  assert.equal(
    (await (await post("/status", accounts.owner)).json()).state,
    "offline",
  );
  await first.close();
  const second = createHub(accounts, {
    deviceStore: openDeviceStore(deviceFile, Object.keys(accounts)),
    freshStatusMs: 6500,
    heartbeatTtl: 18000,
  });
  t.after(async () => await second.close());
  origin = await second.listen();
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "offline",
  );
  assert.equal((await post("/poll", paired.deviceToken)).status, 200);
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "ready",
  );
  assert.equal(
    (await (await post("/status", accounts.owner)).json()).state,
    "offline",
  );
  assert.equal((await post("/disconnect", paired.deviceToken)).status, 200);
  assert.equal((await post("/poll", paired.deviceToken)).status, 401);
});

test("one account keeps two paired devices and routes only to the selected device", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-multidevice-"));
  const accounts = { owner: "owner-key", other: "other-key" };
  const path = join(dir, "devices.json");
  let store = openDeviceStore(path, Object.keys(accounts), {
    initialize: true,
  });
  const projects = await openProjectStore(join(dir, "projects.sqlite"));
  const create = () =>
    createHub(accounts, {
      deviceStore: store,
      backgroundRunnerDb: join(dir, "runner.sqlite"),
      enableTerminal: true,
      enableFileReads: true,
      projectExecution: projects.workspaces,
      verifyPairToken: async (token) => (token === "owner" ? token : null),
    });
  let hub = create();
  let origin = await hub.listen();
  t.after(async () => {
    await hub.close();
    await projects.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (route: string, token: string, body?: object) =>
    fetch(origin + route, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(3000),
    });
  async function pair(deviceName: string) {
    const deviceKey = randomBytes(32).toString("base64url");
    assert.equal(
      (await post("/pair/oauth", "owner", { deviceKey, deviceName })).status,
      200,
    );
    return deviceKey;
  }
  const linux = await pair("Linux");
  const windows = await pair("Windows");
  const [a, b] = hub.listDevices("owner");
  assert.deepEqual([a?.name, b?.name], ["Linux", "Windows"]);
  assert.deepEqual(hub.listDevices("other"), []);
  assert.ok(a && b);
  assert.ok(z.uuid().safeParse(a.device_id).success);
  assert.ok(z.uuid().safeParse(b.device_id).success);
  const linuxBinding = projectDeviceId(digest(linux));
  const windowsBinding = projectDeviceId(digest(windows));
  assert.equal(hub.resolveDeviceBindingId("owner", a.device_id), linuxBinding);
  assert.equal(
    hub.resolveDeviceBindingId("owner", windowsBinding),
    windowsBinding,
  );
  assert.equal(hub.resolveDeviceBindingId("other", b.device_id), undefined);
  for (const token of [linux, windows])
    assert.equal((await post("/poll", token)).status, 200);
  assert.deepEqual(await hub.runTerminal!("owner", { command: "echo test" }), {
    error: "device_selection_required",
  });
  assert.deepEqual(
    await hub.runTerminal!("other", {
      command: "echo test",
      device_id: b.device_id,
    }),
    { error: "device_unavailable" },
  );
  const terminal = hub.runTerminal!("owner", {
    command: "hostname",
    device_id: a.device_id,
  });
  const terminalJob = (await (await post("/jobs/next", linux)).json()).job;
  const result = {
    stdout: "Quantum",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    truncated: false,
  };
  assert.equal(
    (await post("/jobs/result", linux, { id: terminalJob.id, ...result }))
      .status,
    200,
  );
  assert.deepEqual(await terminal, result);

  const job = await hub.submitBackgroundCommand!("owner", {
    command: "echo test",
    device_id: b.device_id,
  });
  assert.ok(job && "jobId" in job);
  assert.equal(
    (await (await post("/jobs/next", windows)).json()).job.id,
    job.jobId,
  );

  const created = await projects.create("owner", {
    name: "Shared project",
    goal: "Fixture",
    requestId: randomUUID(),
  });
  assert.equal(created.kind, "ok");
  if (created.kind !== "ok") return;
  const projectId = created.project.id;
  const folderGrantId = randomUUID();
  assert.ok(
    await projects.workspaces.bind(
      "owner",
      {
        projectId,
        deviceBindingId: linuxBinding,
        folderGrantId,
      },
      "execute",
    ),
  );
  assert.ok(
    await projects.workspaces.bind(
      "owner",
      {
        projectId,
        deviceBindingId: windowsBinding,
        folderGrantId: randomUUID(),
      },
      "execute",
    ),
  );
  assert.deepEqual(
    await hub.readProjectFile!("owner", projectId, "check.txt", 0, 100),
    { error: "device_selection_required" },
  );
  const read = hub.readProjectFile!(
    "owner",
    projectId,
    "check.txt",
    0,
    100,
    undefined,
    false,
    a.device_id,
  );
  const { job: readJob } = await (await post("/jobs/next", linux)).json();
  assert.equal(readJob.operation.input.folderGrantId, folderGrantId);
  assert.equal(
    (
      await post("/jobs/result", windows, {
        id: readJob.id,
        error: "file_unavailable",
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await post("/jobs/result", linux, {
        id: readJob.id,
        error: "file_unavailable",
      })
    ).status,
    200,
  );
  assert.deepEqual(await read, { error: "file_unavailable" });

  const runnerCredentials = [];
  for (const token of [linux, windows]) {
    const response = await post("/runner/enroll", token);
    assert.equal(response.status, 200);
    runnerCredentials.push((await response.json()).token as string);
  }

  await hub.close();
  store = openDeviceStore(path, Object.keys(accounts));
  hub = create();
  origin = await hub.listen();
  assert.deepEqual(hub.listDevices("owner"), [
    { ...a, state: "offline" },
    { ...b, state: "offline" },
  ]);
  assert.deepEqual(
    await hub.runTerminal!("owner", {
      command: "echo test",
      device_id: b.device_id,
    }),
    { error: "device_unavailable" },
  );
  assert.equal((await post("/disconnect", linux)).status, 200);
  assert.equal((await post("/poll", linux)).status, 401);
  assert.equal((await post("/poll", windows)).status, 200);
  assert.equal((await post("/runner/poll", runnerCredentials[0]!)).status, 401);
  assert.equal((await post("/runner/poll", runnerCredentials[1]!)).status, 200);
  assert.deepEqual(hub.listDevices("owner"), [{ ...b, state: "ready" }]);
});
