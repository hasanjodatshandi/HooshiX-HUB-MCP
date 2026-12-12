// Linux integration fixture for the actual standalone service, not a production endpoint.
"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} = require("node:fs");
const http = require("node:http");
const { createHash, randomBytes } = require("node:crypto");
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
  "the standalone service runs terminal and project file jobs over HTTPS without VS Code",
  { timeout: 120000 },
  async (t) => {
    assert.equal(process.platform, "linux");
    const { createHub } = await import("../../out/server/hub.js");
    const store = mkdtempSync(join(tmpdir(), "hooshix-standalone-runner-"));
    const { openProjectStore } = await import(
      "../../out/server/project-store.js"
    );
    const { digest, projectDeviceId } = await import(
      "../../out/server/devices/domain.js"
    );
    const {
      createLocalProjectFolders,
    } = require("../../out/extension/project-folders.cjs");
    const {
      publishRunnerGrants,
    } = require("../../out/extension/runner/project-grants.cjs");
    const {
      saveRunnerWorkFolder,
      forgetRunnerWorkFolder,
      resolveRunnerWorkFolder,
    } = require("../../out/extension/runner/work-folder-grant.cjs");
    const projects = await openProjectStore(join(store, "projects.sqlite"));
    t.after(() => projects.close());
    const project = await projects.create("owner", {
      name: "Runner fixtures",
      goal: "Headless integration",
      requestId: "file-fixtures",
    });
    assert.equal(project.kind, "ok");
    const projectId = project.project.id;
    const projectRoot = join(store, "approved-workspace");
    mkdirSync(projectRoot);
    const workRoot = join(store, "approved-work-folder");
    mkdirSync(workRoot);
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
    const statusKey = randomBytes(32).toString("base64url");
    const hub = createHub(
      { owner: statusKey },
      {
        backgroundRunnerDb: join(store, "hub.sqlite"),
        enableTerminal: true,
        enableFileReads: true,
        enableFileWrites: true,
        enableFileEdits: true,
        enableFileDeletes: true,
        enableFileListings: true,
        projectExecution: projects.workspaces,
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
    const { deviceToken } = await paired.json();
    const namespace = createHash("sha256").update(deviceToken).digest("hex");
    const folders = createLocalProjectFolders();
    const folderGrantId = await folders.select(
      namespace,
      projectId,
      projectRoot,
      "execute",
    );
    assert.ok(folderGrantId);
    assert.ok(folders.confirm(namespace, projectId, folderGrantId));
    assert.equal(
      await projects.workspaces.bind(
        "owner",
        {
          projectId,
          folderGrantId,
          deviceBindingId: projectDeviceId(digest(deviceToken)),
        },
        "execute",
      ),
      true,
    );
    await publishRunnerGrants(store, folders.snapshot(namespace));
    await saveRunnerWorkFolder(store, deviceToken, workRoot);
    const deviceBinding = projectDeviceId(digest(deviceToken));
    assert.equal(
      (await resolveRunnerWorkFolder(store, deviceBinding)).root,
      workRoot,
    );
    assert.equal(await resolveRunnerWorkFolder(store, projectId), undefined);
    const started = await setup("/runner/enroll", deviceToken);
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
    for (let i = 0; i < 80; i++) {
      assert.equal(processWorker.exitCode, null, stderr);
      if (
        (await setup("/status", statusKey).then((r) => r.json())).state ===
        "ready"
      )
        break;
      await sleep(100);
    }
    for (const [command, code, timedOut] of [
      ["printf runner-fixture", 0, false],
      ["printf failure >&2; exit 7", 7, false],
      ["sleep 3 & wait", null, true],
    ]) {
      const job = await hub.submitBackgroundCommand("owner", {
        command,
        cwd: store,
        timeout_ms: 1000,
      });
      assert.ok(job?.jobId, JSON.stringify(job));
      let result;
      for (let i = 0; i < 80; i++) {
        result = await hub.backgroundJobResult("owner", job.jobId);
        if (result?.result) break;
        await sleep(100);
      }
      assert.equal(result?.status, code === 0 ? "complete" : "failed");
      assert.deepEqual(result?.result, {
        stdout: code === 0 ? "runner-fixture" : "",
        stderr: code === 7 ? "failure" : "",
        exitCode: code,
        timedOut,
        truncated: false,
      });
    }
    const direct = await hub.runTerminal("owner", {
      command: "printf direct-runner-fixture",
      cwd: store,
      timeout_ms: 5000,
    });
    assert.deepEqual(direct, {
      stdout: "direct-runner-fixture",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      truncated: false,
    });
    const projectCall = (tool, ...args) =>
      hub[tool]("owner", projectId, ...args);
    assert.deepEqual(
      await projectCall("writeProjectFile", "note.txt", "hello Runner"),
      {
        created: true,
        bytesWritten: 12,
      },
    );
    assert.deepEqual(
      await projectCall("readProjectFile", "note.txt", 0, 4096),
      {
        text: "hello Runner",
        nextOffset: null,
      },
    );
    const preview = await projectCall("previewProjectPatch", [
      { type: "replace", path: "note.txt", find: "hello", text: "verified" },
    ]);
    assert.ok(preview.previewId, JSON.stringify(preview));
    const applied = await projectCall(
      "applyProjectPatch",
      preview.previewId,
      "runner-file-apply",
    );
    assert.deepEqual(applied.files, [{ path: "note.txt", applied: true }]);
    assert.deepEqual(
      await projectCall("runProjectPathOperation", {
        kind: "mkdir",
        path: "sub",
      }),
      { applied: true },
    );
    const copy = await projectCall("runProjectPathOperation", {
      kind: "copy_file",
      path: "note.txt",
      to: "sub/copy.txt",
    });
    assert.ok(copy.jobId, JSON.stringify(copy));
    let copied;
    for (let i = 0; i < 80; i++) {
      copied = await projectCall("runProjectPathOperation", {
        jobId: copy.jobId,
      });
      if (copied.applied || copied.error) break;
      await sleep(100);
    }
    assert.deepEqual(copied, { applied: true });
    assert.equal(
      readFileSync(join(projectRoot, "sub", "copy.txt"), "utf8"),
      "verified Runner",
    );
    assert.deepEqual(await projectCall("deleteProjectFile", "note.txt"), {
      deleted: true,
    });
    // Revoking the local grant denies even a request already permitted by the hub.
    await publishRunnerGrants(
      store,
      JSON.stringify({ version: 1, account: namespace, selections: [] }),
    );
    assert.deepEqual(
      await projectCall("readProjectFile", "sub/copy.txt", 0, 4096),
      { error: "file_unavailable" },
    );
    assert.deepEqual(
      await projectCall("writeProjectFile", "blocked.txt", "blocked"),
      { error: "approval_denied" },
    );
    assert.equal(
      (await hub.readProjectFile("other", projectId, "sub/copy.txt", 0, 4096))
        .error,
      "project_execution_required",
    );
    assert.deepEqual(await hub.writeDeviceFile("owner", "new.txt", "hello"), {
      created: true,
      bytesWritten: 5,
    });
    assert.deepEqual(await hub.readDeviceFile("owner", "new.txt", 0, 4096), {
      text: "hello",
      nextOffset: null,
    });
    const {
      parseEditFileInput,
    } = require("../../out/shared/edit-file-rules.cjs");
    const {
      parseListFilesInput,
    } = require("../../out/shared/list-files-rules.cjs");
    const edit = parseEditFileInput({
      path: "new.txt",
      text: "!",
      position: { at: "end" },
    });
    assert.ok(edit);
    assert.deepEqual(await hub.editDeviceFile("owner", edit), {
      edited: true,
      bytesInserted: 1,
    });
    const listing = await hub.listDeviceFiles(
      "owner",
      parseListFilesInput({ path: "." }),
    );
    assert.ok(listing.entries.some(({ name }) => name === "new.txt"));
    assert.deepEqual(
      await hub.writeTransferredDeviceFile(
        "owner",
        "upload.txt",
        "payload",
        "upload",
      ),
      { created: true, bytesWritten: 7 },
    );
    assert.equal(readFileSync(join(workRoot, "new.txt"), "utf8"), "hello!");
    assert.deepEqual(await hub.deleteDeviceFile("owner", "new.txt"), {
      deleted: true,
    });
    const ongoingGrant = await resolveRunnerWorkFolder(store, deviceBinding);
    await forgetRunnerWorkFolder(store);
    assert.equal(ongoingGrant.current(), false);
    assert.equal(
      await resolveRunnerWorkFolder(store, deviceBinding),
      undefined,
    );
    const end = once(processWorker, "exit");
    assert.equal(ctl("disable"), "disabled");
    assert.equal((await end)[0], 0);
  },
);
