// Opt-in Linux smoke test. Uses a unique systemd unit and synthetic OAuth credentials.
"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const { openBuildStore } = require("./background-runner-build-agent.cjs");
const {
  createLocalBackgroundRunner,
} = require("../../out/extension/background-runner-linux.cjs");

test(
  "isolated authenticated MCP starts a real TypeScript build and cancels queued and running builds",
  { timeout: 30000 },
  async (t) => {
    assert.equal(process.platform, "linux");
    assert.equal(process.env.HOOSHIX_RUN_SYSTEMD_PREVIEW_TEST, "1");
    const { createMcpServer } = await import("../../out/mcp-server.js");
    const { backgroundOperations } = await import(
      "../../out/server/job-operations.js"
    );
    const { generateKeyPair, SignJWT } = await import("jose");
    assert.equal(backgroundOperations.size, 0);

    const project = realpathSync(join(__dirname, "../.."));
    const dir = mkdtempSync(join(tmpdir(), "hooshix-build-systemd-"));
    const storage = join(dir, "owned");
    const bundle = join(dir, "bundle");
    mkdirSync(storage, { mode: 0o700 });
    mkdirSync(bundle, { mode: 0o700 });
    const unitDir = join(homedir(), ".config", "systemd", "user");
    const unitName =
      "hooshix-background-preview-test-" +
      randomBytes(10).toString("hex") +
      ".service";
    const bundledWorker = join(bundle, "background-runner-agent.cjs");
    const systemctl = (...args) =>
      execFileSync("/usr/bin/systemctl", ["--user", ...args], {
        timeout: 5000,
        stdio: "pipe",
      });
    const unit = join(unitDir, unitName);
    t.after(() => {
      let owned = false;
      try {
        owned = readFileSync(unit, "utf8").includes(storage + "/");
      } catch {}
      if (owned) {
        try {
          systemctl("disable", "--now", unitName);
        } catch {}
        rmSync(unit);
        systemctl("daemon-reload");
      }
      rmSync(dir, { recursive: true, force: true });
    });
    copyFileSync(
      join(__dirname, "background-runner-build-agent.cjs"),
      bundledWorker,
    );
    copyFileSync(
      join(project, "out", "extension", "background-runner-preview-store.cjs"),
      join(bundle, "background-runner-preview-store.cjs"),
    );
    cpSync(
      join(project, "out", "extension", "runner"),
      join(bundle, "runner"),
      { recursive: true },
    );
    writeFileSync(
      join(storage, "approved-build.json"),
      JSON.stringify({ project }),
      { flag: "wx", mode: 0o600 },
    );
    const manager = createLocalBackgroundRunner({
      storage,
      unitDir,
      unitName,
      bundledWorker,
    });
    assert.equal(await manager.enable(process.execPath), "running");
    const store = openBuildStore(join(storage, "fixed-build.sqlite"));
    t.after(() => store.close());

    const operation = "fixture_typescript_build";
    const scope = "mcp:status:read";
    backgroundOperations.set(operation, {
      scope,
      parse(input) {
        if (
          !input ||
          Object.keys(input).length !== 1 ||
          typeof input.requestId !== "string" ||
          !/^[a-z0-9-]{1,60}$/.test(input.requestId)
        )
          return;
        return {
          name: operation,
          input: { requestId: input.requestId },
          parseResult: () => undefined,
        };
      },
      formatResult(result) {
        return {
          content: [{ type: "text", text: result.latestOutput }],
          structuredContent: result,
        };
      },
    });
    t.after(() => backgroundOperations.delete(operation));
    const adapter = {
      localOrigin: () => undefined,
      statusCredential: () => undefined,
      projectScopedFiles: false,
      submitBackgroundJob(subject, work) {
        if (work.name !== operation || typeof work.input.requestId !== "string")
          return;
        const row = store.add(subject, work.input.requestId);
        return { jobId: row.id, status: "queued", operation };
      },
      backgroundJobResult(subject, jobId) {
        const row = store.read(subject, jobId);
        if (!row) return;
        if (row.status === "running" || row.status === "queued")
          return {
            operation,
            status: row.status,
            progress: {
              stage: row.cancel
                ? "cancelling"
                : row.status === "running"
                  ? "compiling"
                  : "queued",
              latestOutput: row.log,
            },
          };
        return {
          operation,
          status: row.status === "complete" ? "complete" : "failed",
          result: {
            status: row.status,
            latestOutput: row.log,
            exitCode: row.exit_code,
          },
        };
      },
      cancelBackgroundJob(subject, jobId) {
        const row = store.cancel(subject, jobId);
        if (!row) return;
        return {
          status:
            row.status === "cancelled"
              ? "cancelled"
              : row.status === "running"
                ? "cancelling"
                : "finished",
        };
      },
    };
    const issuer = "https://fixed-build-fixture.invalid";
    const resource = issuer + "/mcp";
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const issue = (subject) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2m")
        .sign(privateKey);
    const owner = await issue("build-owner");
    const other = await issue("build-other");
    const server = createMcpServer({
      resource,
      issuer,
      allowedSubjects: ["build-owner", "build-other"],
      resolveKey: async () => publicKey,
      services: { hub: adapter },
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(
      () =>
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const address = server.address();
    async function rpc(method, params, token = owner) {
      const response = await fetch(
        "http://127.0.0.1:" + address.port + "/mcp",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(2500),
        },
      );
      assert.equal(response.status, 200);
      return (await response.json()).result;
    }
    const call = (name, args, token) =>
      rpc("tools/call", { name, arguments: args }, token);
    const submit = async (requestId) =>
      (await call("start_background_job", { operation, input: { requestId } }))
        .structuredContent.jobId;
    const state = (jobId) => call("background_job_result", { jobId });
    const wait = async (id, status) => {
      for (let i = 0; i < 200; i++) {
        const row = store.read("build-owner", id);
        if (row?.status === status) return row;
        if (
          row &&
          ["complete", "failed", "cancelled", "interrupted"].includes(
            row.status,
          )
        )
          assert.fail(
            "Unexpected terminal state: " + row.status + " " + row.log,
          );
        await sleep(50);
      }
      assert.fail("Timeout waiting for " + status);
    };

    const tools = await rpc("tools/list", {});
    assert.ok(
      tools.tools.some((tool) => tool.name === "cancel_background_job"),
    );
    const unsupported = await call("start_background_job", {
      operation,
      input: { requestId: "invalid-example", command: "not accepted" },
    });
    assert.equal(unsupported.isError, true);

    const successful = await submit("build-success");
    await wait(successful, "running");
    const live = (await state(successful)).structuredContent;
    assert.equal(live.progress.stage, "compiling");
    assert.equal("percent" in live.progress, false);
    const queued = await submit("build-queued-cancel");
    assert.equal(
      (await call("cancel_background_job", { jobId: queued }, other)).isError,
      true,
    );
    assert.equal(
      (await call("cancel_background_job", { jobId: queued })).structuredContent
        .status,
      "cancelled",
    );
    assert.equal((await state(queued)).structuredContent.status, "cancelled");
    assert.equal(await submit("build-success"), successful);

    await wait(successful, "complete");
    const done = (await state(successful)).structuredContent;
    assert.equal(done.exitCode, 0);
    assert.match(done.latestOutput, /finished successfully/);
    const artifact = join(
      storage,
      "builds",
      successful,
      "server",
      "start-hub.js",
    );
    assert.ok(statSync(artifact).size > 500);
    assert.match(readFileSync(artifact, "utf8"), /createMcpServer/);

    const running = await submit("build-running-cancel");
    await wait(running, "running");
    assert.equal(
      (await call("cancel_background_job", { jobId: running }))
        .structuredContent.status,
      "cancelling",
    );
    await wait(running, "cancelled");
    const stopped = (await state(running)).structuredContent;
    assert.equal(stopped.status, "cancelled");
    assert.match(stopped.latestOutput, /Compiler stopped after cancellation/);
    assert.equal(
      (await call("help", { tool: "cancel_background_job" })).isError,
      undefined,
    );

    const disabled = await manager.disable();
    assert.ok(["stopped", "draining"].includes(disabled));
    for (let i = 0; i < 20 && (await manager.status()) !== "stopped"; i++)
      await sleep(150);
    assert.equal(await manager.status(), "stopped");
  },
);
