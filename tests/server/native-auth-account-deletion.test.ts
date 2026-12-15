import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createNativeIdentity } from "../../out/native-auth/server.js";
import { NativeAuthStore } from "../../out/native-auth/infrastructure/sqlite-store.js";
import {
  generateIdentityKeys,
  readIdentityKeys,
} from "../../out/native-auth/infrastructure/keys.js";
import { openNativeAccountPolicy } from "../../out/native-auth/infrastructure/account-policy.js";
import { oauthAdapter } from "../../out/native-auth/infrastructure/oidc-adapter.js";
import { finishPurgedAccounts } from "../../out/native-auth/application/account-deletions.js";
import { accountDataPurged } from "../../out/server/account-deletion-markers.js";
import { sweepAccountDeletions } from "../../out/server/account-deletions.js";
import { openDeviceStore, digest } from "../../out/server/device-store.js";
import { openDeviceJobStore } from "../../out/server/devices/infrastructure/sqlite-job-store.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";
import { createHub } from "../../out/server/hub.js";
import { createServer } from "node:http";

test("admin deletion revokes access and purges the target account across persistent services", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-account-deletion-"));
  const dir = join(root, "identity");
  const hubDir = join(root, "hub");
  await mkdir(hubDir, { mode: 0o700 });
  const devicesPath = join(hubDir, "devices.json");
  const runnerPath = join(hubDir, "runner.sqlite");
  const store = await NativeAuthStore.open(dir);
  const policy = openNativeAccountPolicy(dir);
  const deviceStore = openDeviceStore(devicesPath, [], {
    initialize: true,
    isAccountActive: policy.active,
  });
  const projects = await openProjectStore(join(hubDir, "projects.sqlite"));
  const jobs = await openDeviceJobStore(join(hubDir, "jobs.sqlite"));
  const runner = await openRunnerLedger(runnerPath, undefined, () => true);
  const password = "account-fixture-password-42";
  const admin = await store.addAccount(
    "admin@example.invalid",
    "Admin",
    password,
    true,
  );
  const target = await store.addAccount(
    "target@example.invalid",
    "Target",
    password,
  );
  const other = await store.addAccount(
    "other@example.invalid",
    "Other",
    password,
  );
  const grant = oauthAdapter(store.db, "Grant");
  const refresh = oauthAdapter(store.db, "RefreshToken");
  const interaction = oauthAdapter(store.db, "Interaction");
  const fixtures = new Map<
    string,
    {
      sid: string;
      project: string;
      job: string;
      runnerJob: string;
      runnerToken: string;
    }
  >();
  for (const account of [target, other]) {
    const id = account.id;
    await store.changePermissions(admin, id, account.permissions, true);
    const verification = await store.issueEmailAction(
      "verify",
      account.email,
      "",
      id,
    );
    assert.ok(verification);
    assert.equal(
      await store.completeEmailAction("verify", verification, ""),
      true,
    );
    assert.ok(await store.issueEmailAction("reset", account.email, ""));
    await grant.upsert("grant-" + id, { accountId: id }, 3600);
    await refresh.upsert("refresh-" + id, { grantId: "grant-" + id }, 3600);
    await interaction.upsert(
      "interaction-" + id,
      { result: { login: { accountId: id } } },
      3600,
    );
    // Simulate an interaction stored before the adapter indexed the nested account ID.
    await store.db
      .updateTable("oauth")
      .set({ account_id: null })
      .where("id", "=", "interaction-" + id)
      .execute();
    const session = await store.session(id);
    assert.ok(session);
    const keyHash = digest(randomBytes(32).toString("base64url"));
    deviceStore.set(id, keyHash, account.name);
    const created = await projects.create(id, {
      name: account.name,
      goal: "Fixture",
      requestId: "create",
    });
    assert.equal(created.kind, "ok");
    const project = created.project.id;
    assert.equal(
      (
        await projects.memories.create(id, {
          projectId: project,
          title: "Keep private",
          content: "Account data",
          requestId: "save-memory",
          expectedRevision: 1,
        })
      ).kind,
      "ok",
    );
    const job = randomUUID();
    assert.equal(
      await jobs.add(
        job,
        id,
        {
          name: "fixture",
          input: {},
          parseResult: () => undefined,
        },
        true,
        60_000,
        keyHash,
      ),
      true,
    );
    assert.equal(await jobs.finish(job, { example: true }, true), true);
    const runnerToken = await runner.issue(id, keyHash);
    assert.ok(runnerToken);
    const task = await runner.submit(
      id,
      keyHash,
      "build",
      "node_build_test_v1",
      {
        projectId: project,
        folderGrantId: randomUUID(),
      },
    );
    assert.ok(task);
    assert.equal(
      await runner.report(runnerToken, task.id, {
        seq: 1,
        status: "running",
        percent: 5,
        output: "Private runner log",
      }),
      true,
    );
    fixtures.set(id, {
      sid: session.token,
      project,
      job,
      runnerJob: task.id,
      runnerToken,
    });
  }
  const a = fixtures.get(target.id)!;
  const b = fixtures.get(other.id)!;
  const hub = createHub(
    {},
    {
      deviceStore,
      isAccountActive: policy.active,
      enableFileReads: true,
      jobStore: jobs,
      createBackgroundRunner: async () => runner,
    },
  );
  await hub.listen();
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.close();
    await projects.close();
    policy.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = "http://127.0.0.1:" + port;
  const prefix = "/oauth";
  generateIdentityKeys(dir);
  const { app } = createNativeIdentity(
    {
      origin,
      prefix,
      issuer: origin + prefix,
      port,
      secure: false,
      dataDir: dir,
      allowRegistration: false,
      chatGptRedirects: [],
      approvalRedirects: [],
    },
    store,
    readIdentityKeys(dir),
    { deviceStatePath: devicesPath },
  );
  server.on("request", app);
  const adminSession = await store.session(admin.id);
  assert.ok(adminSession);
  const request = (
    path: string,
    sid: string,
    fields?: Record<string, string>,
    from = origin,
  ) =>
    fetch(origin + prefix + "/console" + path, {
      redirect: "manual",
      headers: { Cookie: "hooshix_console_dev=" + sid, Origin: from },
      ...(fields ? { method: "POST", body: new URLSearchParams(fields) } : {}),
    });
  const path = "/users/" + target.id + "/delete";
  const confirmation = { confirmation: target.email };
  assert.match(
    await (await request("/users", adminSession.token)).text(),
    new RegExp(path),
  );
  assert.match(
    await (await request(path, adminSession.token)).text(),
    /name="confirmation"/,
  );
  assert.equal((await request(path, b.sid, confirmation)).status, 403);
  assert.equal(
    (
      await request(
        path,
        adminSession.token,
        confirmation,
        "https://other.invalid",
      )
    ).status,
    403,
  );
  assert.equal(
    (await request(path, adminSession.token, { confirmation: other.email }))
      .status,
    400,
  );
  assert.equal(
    (
      await request("/users/" + admin.id + "/delete", adminSession.token, {
        confirmation: admin.email,
      })
    ).status,
    404,
  );
  assert.equal(policy.active(target.id), true);
  assert.equal(
    (await request(path, adminSession.token, confirmation)).status,
    303,
  );
  assert.equal(await store.sessionAccount(a.sid), undefined);
  assert.equal(await store.session(target.id), undefined);
  assert.equal(policy.active(target.id), false);
  assert.equal(await store.authenticate(target.email, password), undefined);
  assert.equal(await store.emailVerified(target.id), false);
  assert.equal(await grant.find("grant-" + target.id), undefined);
  assert.equal(await refresh.find("refresh-" + target.id), undefined);
  assert.equal(await interaction.find("interaction-" + target.id), undefined);
  assert.ok(await interaction.find("interaction-" + other.id));
  await assert.rejects(grant.upsert("stale", { accountId: target.id }, 3600), {
    message: "invalid_grant",
  });
  assert.deepEqual(policy.pendingDeletions(), [target.id]);
  await finishPurgedAccounts(store, devicesPath);
  assert.deepEqual(policy.pendingDeletions(), [target.id]);

  const purge = async (id: string) => {
    await hub.purgeAccount(id, async () => {});
    await projects.purgeAccount(id);
  };
  await sweepAccountDeletions(devicesPath, policy.pendingDeletions, purge);
  assert.equal(await accountDataPurged(devicesPath, target.id), true);
  assert.deepEqual(
    deviceStore.entries().map(([owner]) => owner),
    [other.id],
  );
  assert.deepEqual(
    openDeviceStore(devicesPath, [], {
      isAccountActive: policy.active,
    }).entries(),
    deviceStore.entries(),
  );
  assert.equal(await projects.get(target.id, a.project), undefined);
  assert.ok(await projects.get(other.id, b.project));
  assert.equal(await jobs.result(target.id, a.job), undefined);
  assert.equal((await jobs.result(other.id, b.job))?.status, "complete");
  assert.equal(await runner.identify(a.runnerToken), undefined);
  assert.equal(await runner.result(target.id, a.runnerJob), undefined);
  assert.ok(await runner.identify(b.runnerToken));
  assert.ok(await runner.result(other.id, b.runnerJob));
  const db = new DatabaseSync(runnerPath, { readOnly: true });
  try {
    assert.equal(
      db
        .prepare("select id from runner_job_reports where id = ?")
        .get(a.runnerJob),
      undefined,
    );
    assert.ok(
      db
        .prepare("select id from runner_job_reports where id = ?")
        .get(b.runnerJob),
    );
  } finally {
    db.close();
  }
  assert.equal((await store.sessionAccount(b.sid))?.id, other.id);
  await finishPurgedAccounts(store, devicesPath);
  assert.deepEqual(policy.pendingDeletions(), []);
  await sweepAccountDeletions(devicesPath, policy.pendingDeletions, purge);
  assert.equal(await accountDataPurged(devicesPath, target.id), false);
});
