import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { createHub } from "../../out/server/hub.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import runner from "../../out/extension/background-runner-sync.cjs";
import handlers from "../../out/extension/device-job-handlers.cjs";
import { openDeviceJobStore } from "../../out/server/device-job-store.js";
import { parseTerminalResult } from "../../out/shared/terminal.cjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createRunnerHttp } from "../../out/server/background-runner-http.js";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("runner transport has separate enrollment, progress and ownership", async (t) => {
  const deviceKey = randomBytes(32).toString("base64url");
  let active = true;
  const ledger = await openRunnerLedger(":memory:", () => active);
  const routes = createRunnerHttp(ledger, (key) =>
    key === deviceKey && active
      ? { account: "owner", device: "pc" }
      : undefined,
  );
  const server = createServer(async (req, res) => {
    if (!(await routes(req, res))) {
      res.writeHead(404);
      res.end();
    }
  }).listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise<void>((resolve) =>
        server.close(async () => {
          await ledger.close();
          resolve();
        }),
      ),
  );
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const call = (path: string, key: string, body?: object) =>
    fetch("http://127.0.0.1:" + address.port + "/runner/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(2000),
    });
  const a = await call("enroll", deviceKey);
  assert.equal(a.status, 200);
  const credential = ((await a.json()) as { token: string }).token;
  assert.equal((await call("poll", deviceKey)).status, 401);
  assert.equal((await call("enroll", credential)).status, 401);
  const job = (await ledger.submit(
    "owner",
    "pc",
    "demo-1",
    "validate_sample_data",
  ))!;
  const delivery = await call("poll", credential);
  assert.equal(delivery.status, 200);
  assert.deepEqual(await delivery.json(), {
    jobs: [{ id: job.id, status: "queued", operation: "validate_sample_data" }],
  });
  const payload = {
    id: job.id,
    status: "running",
    seq: 1,
    percent: 10,
    output: "started",
  };
  assert.equal(
    (await call("report", credential, { ...payload, command: "unexpected" }))
      .status,
    400,
  );
  assert.equal(
    (await call("report", credential, { ...payload, output: "x".repeat(5000) }))
      .status,
    400,
  );
  assert.equal((await call("report", credential, payload)).status, 200);
  assert.equal((await call("report", credential, payload)).status, 200);
  assert.equal((await ledger.result("owner", job.id))?.percent, 10);
  active = false;
  assert.equal((await call("poll", credential)).status, 401);
  assert.equal((await call("report", credential, payload)).status, 401);
});

test("a real HTTP disconnect and server restart do not interrupt bundled validation or duplicate work", async () => {
  const root = mkdtempSync(join(tmpdir(), "hooshix-runner-network-"));
  const file = join(root, "hub.sqlite");
  let ledger = await openRunnerLedger(file);
  const credential = (await ledger.issue("owner", "pc"))!;
  const job = (await ledger.submit(
    "owner",
    "pc",
    "one",
    "validate_sample_data",
  ))!;
  let port = 0;
  let server: ReturnType<typeof createServer> | undefined;
  async function start() {
    const route = createRunnerHttp(ledger, () => undefined);
    server = createServer(async (req, res) => {
      if (!(await route(req, res))) {
        res.writeHead(404);
        res.end();
      }
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    port = addr.port;
  }
  async function stop() {
    if (!server) return;
    const instance = server;
    server = undefined;
    await new Promise<void>((resolve) => instance.close(() => resolve()));
  }
  const local = await runner.openRunnerSync(
    join(root, "device.sqlite"),
    async (route, body) => {
      const response = await fetch(
        "http://127.0.0.1:" + port + "/runner/" + route,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + credential,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(2000),
        },
      );
      if (!response.ok) throw new Error("runner_request_failed");
      return response.json();
    },
  );
  try {
    await start();
    await local.sync();
    assert.equal((await ledger.result("owner", job.id))?.status, "running");
    await stop();
    await ledger.close();
    for (let i = 0; i < 10; i++) await local.advanceBundledValidation();
    assert.equal((await local.state(job.id))?.status, "complete");
    await assert.rejects(local.sync());
    ledger = await openRunnerLedger(file);
    await start();
    await local.sync();
    assert.deepEqual(
      { ...(await ledger.result("owner", job.id)) },
      {
        id: job.id,
        status: "complete",
        seq: 11,
        percent: 100,
        output: "Validated 20000 of 20000 bundled rows",
      },
    );
    await local.sync();
    assert.equal((await local.state(job.id))?.seq, 11);
    assert.deepEqual(
      await ledger.submit("owner", "pc", "one", "validate_sample_data"),
      job,
    );
  } finally {
    await local.close();
    await stop();
    await ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the real hub provisions runner credentials only for its paired device", async (t) => {
  const keys = new Map([
    ["valid-pair.a", "alice"],
    ["valid-pair.b", "bob"],
  ]);
  const hub = createHub(
    { alice: "status-key-a", bob: "status-key-b" },
    {
      backgroundRunnerDb: ":memory:",
      verifyPairToken: async (token) => keys.get(token) ?? null,
    },
  );
  const origin = await hub.listen();
  t.after(async () => await hub.close());
  const call = (path: string, key: string) =>
    fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + key },
      signal: AbortSignal.timeout(2000),
    });
  assert.equal(
    (await call("/runner/enroll", randomBytes(32).toString("base64url")))
      .status,
    401,
  );
  const a = await call("/pair/oauth", "valid-pair.a");
  assert.equal(a.status, 200);
  const key = ((await a.json()) as { deviceToken: string }).deviceToken;
  const enrolled = await call("/runner/enroll", key);
  assert.equal(enrolled.status, 200);
  const credential = ((await enrolled.json()) as { token: string }).token;
  assert.equal((await call("/runner/poll", key)).status, 401);
  const job = (await hub.runnerJobs?.submit(
    "alice",
    "first",
    "validate_sample_data",
  ))!;
  assert.ok(job.id);
  assert.equal(await hub.runnerJobs?.result("bob", job.id), undefined);
  assert.equal((await call("/runner/poll", credential)).status, 200);
  assert.equal((await call("/disconnect", key)).status, 200);
  assert.equal((await call("/runner/poll", credential)).status, 401);
});

test("MCP can start and read the authorized fixed Runner operation and command jobs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hooshix-mcp-commands-"));
  const jobStore = await openDeviceJobStore(join(root, "jobs.sqlite"));
  const hub = createHub(
    { alice: "status-key", bob: "other-status" },
    {
      backgroundRunnerDb: ":memory:",
      enableTerminal: true,
      jobStore,
      verifyPairToken: async (token) =>
        token === "fixture.token" ? "alice" : null,
    },
  );
  const origin = await hub.listen();
  t.after(async () => {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  const hubCall = (route: string, key: string, body?: object) =>
    fetch(origin + route, {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(2000),
    });
  const pair = await hubCall("/pair/oauth", "fixture.token");
  assert.equal(pair.status, 200);
  const deviceKey = ((await pair.json()) as { deviceToken: string })
    .deviceToken;
  const enrollment = await hubCall("/runner/enroll", deviceKey);
  const runner = ((await enrollment.json()) as { token: string }).token;
  const issuer = "https://hooshix-runner-test.invalid",
    resource = issuer + "/mcp";
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const mcp = createMcpServer({
    issuer,
    resource,
    allowedSubjects: ["alice", "bob"],
    resolveKey: async () => publicKey,
    services: { hub },
    enableTerminal: true,
  }).listen(0, "127.0.0.1");
  await once(mcp, "listening");
  t.after(() => new Promise<void>((resolve) => mcp.close(() => resolve())));
  const address = mcp.address();
  assert.ok(address && typeof address !== "string");
  const mcpPort = address.port;
  const token = (sub: string, scope: string) =>
    new SignJWT({ scope })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuer(issuer)
      .setAudience(resource)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(privateKey);
  const runnerOnly = await token("alice", "mcp:status:read mcp:runner:run");
  const scoped = await token(
    "alice",
    "mcp:status:read mcp:runner:run mcp:terminal:shell",
  );
  const ordinary = await token("alice", "mcp:status:read");
  const other = await token("bob", "mcp:status:read mcp:runner:run");
  async function rpc(method: string, params: object, credential = scoped) {
    const reply = await fetch("http://127.0.0.1:" + mcpPort + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + credential,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(reply.status, 200);
    return ((await reply.json()) as { result: any }).result;
  }
  const visible = (await rpc("tools/list", {})).tools as { name: string }[];
  assert.ok(visible.some((t) => t.name === "start_background_job"));
  const notVisible = (await rpc("tools/list", {}, ordinary)).tools as {
    name: string;
  }[];
  assert.equal(
    notVisible.some((t) => t.name === "start_background_job"),
    false,
  );
  for (const name of ["background_job_list", "background_job_logs"]) {
    assert.ok(visible.some((t) => t.name === name));
    assert.equal(
      notVisible.some((t) => t.name === name),
      false,
    );
  }
  const call = (name: string, args: object, c?: string) =>
    rpc("tools/call", { name, arguments: args }, c);
  const input = {
    operation: "validate_sample_data",
    input: { requestId: "one" },
  };
  for (const invalid of [
    { operation: input.operation },
    { ...input, cwd: "." },
    { ...input, timeout_ms: 1000 },
    { command: "echo fixture", input: input.input },
    { command: "echo fixture", ...input },
  ]) {
    const reply = await call("start_background_job", invalid);
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /Input validation error/);
  }
  assert.equal((await hubCall("/poll", deviceKey)).status, 200);
  const denied = await call(
    "start_background_job",
    { command: "echo fixture" },
    runnerOnly,
  );
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Input validation error/);
  const limitedHelp = await call(
    "help",
    { tool: "start_background_job" },
    runnerOnly,
  );
  assert.deepEqual(limitedHelp.structuredContent.tool.examples, [
    {
      operation: "validate_sample_data",
      input: { requestId: "sample-validation" },
    },
  ]);
  assert.match(
    limitedHelp.structuredContent.tool.notes,
    /bundled validation sample/,
  );
  assert.doesNotMatch(limitedHelp.structuredContent.tool.approval, /sudo/);
  const commandHelp = await call("help", { tool: "start_background_job" });
  assert.match(
    commandHelp.structuredContent.tool.approval,
    /terminal permission/,
  );
  assert.ok(
    commandHelp.structuredContent.tool.examples.some(
      (example: { command?: string }) => example.command,
    ),
  );
  const workflow = (await call("help", { goal: "commands" }, runnerOnly))
    .structuredContent.workflow;
  assert.ok(workflow.available);
  assert.ok(
    workflow.steps.every(
      (step: { tools: string[] }) =>
        !step.tools.includes("start_background_job"),
    ),
  );
  const started = await call("start_background_job", input, runnerOnly);
  const jobId = started.structuredContent.jobId;
  assert.ok(jobId);
  assert.equal(
    (await call("start_background_job", input)).structuredContent.jobId,
    jobId,
  );
  assert.equal(
    (await call("background_job_result", { jobId }, other)).isError,
    true,
  );
  assert.equal(
    (
      await hubCall("/runner/report", runner, {
        id: jobId,
        status: "running",
        seq: 1,
        percent: 10,
        output: "started",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await hubCall("/runner/report", runner, {
        id: jobId,
        status: "complete",
        seq: 2,
        percent: 100,
        output: "validated",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("background_job_result", { jobId })).structuredContent.status,
    "complete",
  );
  assert.deepEqual(
    (await call("background_job_list", {}, other)).structuredContent,
    { jobs: [], nextBeforeJobId: null },
  );
  assert.equal(
    (await call("background_job_list", { beforeJobId: jobId }, other)).isError,
    true,
  );
  assert.equal(
    (await call("background_job_logs", { jobId }, other)).isError,
    true,
  );
  assert.deepEqual(
    (await call("background_job_logs", { jobId, limit: 1 })).structuredContent,
    {
      jobId,
      latest: { seq: 2, status: "complete", percent: 100, output: "validated" },
      reports: [
        { seq: 2, status: "complete", percent: 100, output: "validated" },
      ],
      moreRetainedReports: true,
    },
  );
  assert.equal(
    (await call("background_job_logs", { jobId })).structuredContent.reports
      .length,
    2,
  );
  const queued = (
    await call("start_background_job", {
      ...input,
      input: { requestId: "cancel-queued" },
    })
  ).structuredContent.jobId;
  assert.equal(
    (await call("cancel_background_job", { jobId: queued }, other)).isError,
    true,
  );
  assert.equal(
    (await call("cancel_background_job", { jobId: queued })).structuredContent
      .status,
    "cancelled",
  );
  assert.equal(
    (
      await hubCall("/runner/report", runner, {
        id: queued,
        status: "running",
        seq: 1,
        percent: 0,
        output: "started",
      })
    ).status,
    409,
  );
  const active = (
    await call("start_background_job", {
      ...input,
      input: { requestId: "cancel-active" },
    })
  ).structuredContent.jobId;
  assert.equal(
    (
      await hubCall("/runner/report", runner, {
        id: active,
        status: "running",
        seq: 1,
        percent: 10,
        output: "started",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("cancel_background_job", { jobId: active })).structuredContent
      .status,
    "cancelling",
  );
  const poll = await hubCall("/runner/poll", runner);
  assert.deepEqual(await poll.json(), {
    jobs: [
      {
        id: active,
        status: "running",
        operation: "validate_sample_data",
        cancelRequested: true,
      },
    ],
  });
  assert.equal(
    (
      await hubCall("/runner/report", runner, {
        id: active,
        status: "cancelled",
        seq: 2,
        percent: 10,
        output: "cancelled",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("background_job_result", { jobId: active })).structuredContent
      .status,
    "cancelled",
  );
  const first = (await call("background_job_list", { limit: 1 }))
    .structuredContent;
  assert.deepEqual(first, {
    jobs: [
      {
        jobId: active,
        operation: "validate_sample_data",
        status: "cancelled",
        percent: 10,
      },
    ],
    nextBeforeJobId: active,
  });
  const next = (
    await call("background_job_list", { limit: 2, beforeJobId: active })
  ).structuredContent;
  assert.deepEqual(
    next.jobs.map((j: { jobId: string }) => j.jobId),
    [queued, jobId],
  );
  assert.equal(next.nextBeforeJobId, null);

  const command = "echo fixture";
  const commandJob = await call("start_background_job", { command, cwd: root });
  assert.equal(commandJob.isError, undefined);
  const commandId = commandJob.structuredContent.jobId as string;
  assert.ok(commandId);
  assert.equal(
    (await call("background_job_result", { jobId: commandId }))
      .structuredContent.status,
    "queued",
  );
  const devicePoll = await hubCall("/jobs/next", deviceKey);
  const { job } = await devicePoll.json();
  assert.equal(job.id, commandId);
  assert.equal(job.operation.name, "terminal_run");
  assert.equal(
    (await call("background_job_result", { jobId: commandId }))
      .structuredContent.status,
    "running",
  );
  const execution = await handlers.executeDeviceJob(job, {
    workFolder: root,
    log() {},
  });
  assert.ok(execution);
  const output = parseTerminalResult(execution.result);
  assert.ok(output && "stdout" in output);
  assert.equal(output.stdout.trim().replace(/^"|"$/g, ""), "fixture");
  assert.equal(output.exitCode, 0);
  assert.equal(
    (
      await hubCall("/jobs/result", deviceKey, {
        id: commandId,
        ...output,
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (await call("background_job_result", { jobId: commandId }))
      .structuredContent.result,
    output,
  );
  assert.equal(
    (await call("background_job_result", { jobId: commandId }, other)).isError,
    true,
  );
  assert.equal(
    (await call("background_job_logs", { jobId: commandId }, other)).isError,
    true,
  );
  assert.equal(
    (await call("background_job_result", { jobId: commandId }, runnerOnly))
      .isError,
    true,
  );
  assert.equal(
    (await call("background_job_logs", { jobId: commandId }, runnerOnly))
      .isError,
    true,
  );
  const commandLog = (await call("background_job_logs", { jobId: commandId }))
    .structuredContent.latest;
  assert.deepEqual(JSON.parse(commandLog.output), output);
  assert.equal(
    (await call("cancel_background_job", { jobId: commandId })).isError,
    true,
  );

  const paged: string[] = [];
  let cursor: string | null = null;
  do {
    const { structuredContent: page } = await call("background_job_list", {
      limit: 1,
      ...(cursor ? { beforeJobId: cursor } : {}),
    });
    assert.equal(page.jobs.length, 1);
    paged.push(page.jobs[0].jobId);
    assert.ok(paged.length <= 4, "Cursor repeated a previously listed job");
    cursor = page.nextBeforeJobId;
  } while (cursor);
  assert.deepEqual(paged, [active, queued, jobId, commandId]);
});
