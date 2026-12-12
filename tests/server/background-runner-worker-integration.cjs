// Linux integration fixture for the actual standalone service, not a production endpoint.
"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { copyFileSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const {
  saveRunnerCredential,
} = require("../../out/extension/background-runner-credential.cjs");
const {
  installRunnerDependencies,
  prepareRunnerModuleDirectory,
  runnerWorkerFiles,
} = require("../../out/extension/runner/worker-files.cjs");

test(
  "the separate service runs its fixed job over HTTPS and exits on disable",
  { timeout: 30000 },
  async (t) => {
    assert.equal(process.platform, "linux");
    const { createHub } = await import("../../out/server/hub.js");
    const store = mkdtempSync(join(tmpdir(), "hooshix-standalone-runner-"));
    const cert = join(store, "fixture.pem"),
      key = join(store, "fixture.key");
    t.after(() => rmSync(store, { recursive: true, force: true }));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-noenc",
        "-newkey",
        "rsa:2048",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore", timeout: 6000 },
    );
    const hub = createHub(
      { owner: "unused" },
      {
        backgroundRunnerDb: join(store, "hub.sqlite"),
        verifyPairToken: async (token) =>
          token === "fixture.token" ? "owner" : null,
      },
    );
    const origin = await hub.listen();
    t.after(() => hub.close());
    const proxy = https
      .createServer(
        { key: readFileSync(key), cert: readFileSync(cert) },
        (req, res) => {
          const forward = http.request(
            new URL(req.url, origin),
            { method: req.method, headers: req.headers },
            (backend) => {
              res.writeHead(backend.statusCode, backend.headers);
              backend.pipe(res);
            },
          );
          forward.on("error", () => {
            res.writeHead(502);
            res.end();
          });
          req.pipe(forward);
        },
      )
      .listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(() => new Promise((resolve) => proxy.close(resolve)));
    const tls = "https://127.0.0.1:" + proxy.address().port;
    const setup = async (route, token) =>
      fetch(origin + route, {
        method: "POST",
        headers: { authorization: "Bearer " + token },
      });
    const paired = await setup("/pair/oauth", "fixture.token");
    assert.equal(paired.status, 200);
    const started = await setup(
      "/runner/enroll",
      (await paired.json()).deviceToken,
    );
    assert.equal(started.status, 200);
    const secret = (await started.json()).token;
    await saveRunnerCredential(
      join(store, "runner-credential.json"),
      secret,
      tls,
    );
    const bundledWorker = join(
      __dirname,
      "../../out/extension/background-runner-service.cjs",
    );
    const worker = join(store, "background-runner-agent.cjs");
    await prepareRunnerModuleDirectory(store);
    await installRunnerDependencies(bundledWorker, store);
    for (const [source, destination] of runnerWorkerFiles(
      bundledWorker,
      worker,
      "linux",
    ))
      copyFileSync(source, destination);
    const heartbeat = join(store, "heartbeat.json");
    const args = [worker, heartbeat];
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: cert };
    const ctl = (action) =>
      execFileSync(process.execPath, [...args, action], {
        env,
        stdio: "pipe",
        timeout: 5000,
        encoding: "utf8",
      }).trim();
    assert.equal(ctl("enable"), "enabled");
    const processWorker = spawn(process.execPath, args, {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    processWorker.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-1024);
    });
    t.after(async () => {
      if (
        processWorker.exitCode === null &&
        processWorker.signalCode === null
      ) {
        processWorker.kill("SIGTERM");
        await once(processWorker, "exit");
      }
    });
    const a = await hub.runnerJobs.submit(
      "owner",
      "fixture-one",
      "validate_sample_data",
    );
    const b = await hub.runnerJobs.submit(
      "owner",
      "fixture-two",
      "validate_sample_data",
    );
    assert.ok(a?.id && b?.id);
    const status = async (id) =>
      (await hub.runnerJobs.result("owner", id))?.status;
    let observedParallel = false;
    for (let i = 0; i < 120; i++) {
      assert.equal(processWorker.exitCode, null, stderr);
      if (
        (await status(a.id)) === "running" &&
        (await status(b.id)) === "running"
      )
        observedParallel = true;
      if (
        (await status(a.id)) === "complete" &&
        (await status(b.id)) === "complete"
      )
        break;
      await sleep(100);
    }
    assert.equal(observedParallel, true);
    for (const id of [a.id, b.id]) {
      const result = await hub.runnerJobs.result("owner", id);
      assert.equal(result.status, "complete");
      assert.equal(result.percent, 100);
      assert.equal(result.output, "Validated 20000 of 20000 bundled rows");
    }
    const end = once(processWorker, "exit");
    assert.equal(ctl("disable"), "disabled");
    assert.equal((await end)[0], 0);
  },
);
