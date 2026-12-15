// Deliberate systemd smoke test. Run explicitly on a disposable user test session.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { backgroundOperations } from "../../out/server/job-operations.js";
import type { ToolServices } from "../../out/server/tools/register-tools.js";
import { createLocalBackgroundRunner } from "../../out/extension/background-runner-linux.cjs";
import { openBackgroundRunnerPreview } from "../../out/extension/background-runner-preview-store.cjs";

test(
  "Linux service recovers a partial install, runs MCP jobs, and drains without losing queued work",
  { timeout: 25000 },
  async (t) => {
    assert.equal(process.platform, "linux");
    assert.equal(process.env.HOOSHIX_RUN_SYSTEMD_PREVIEW_TEST, "1");
    const dir = mkdtempSync(join(tmpdir(), "hooshix-runner-systemd-"));
    const storage = join(dir, "owned");
    const unitDir = join(homedir(), ".config", "systemd", "user");
    const unitName =
      "hooshix-background-preview-test-" +
      randomBytes(10).toString("hex") +
      ".service";
    const bundledWorker = fileURLToPath(
      new URL(
        "../../out/extension/background-runner-agent.cjs",
        import.meta.url,
      ),
    );
    const manager = createLocalBackgroundRunner({
      storage,
      unitDir,
      unitName,
      bundledWorker,
    });
    const control = (...args: string[]) =>
      execFileSync("/usr/bin/systemctl", ["--user", ...args], {
        timeout: 5000,
        encoding: "utf8",
      }).trim();
    t.after(() => {
      const unit = join(unitDir, unitName);
      let ours = false;
      try {
        ours = readFileSync(unit, "utf8").includes(storage + "/");
      } catch {}
      if (ours) {
        try {
          control("disable", "--now", unitName);
        } catch {}
        rmSync(unit);
        control("daemon-reload");
      }
      rmSync(dir, { recursive: true, force: true });
    });
    mkdirSync(storage, { mode: 0o700 });
    const worker = join(storage, "background-runner-agent.cjs");
    const retained = join(storage, "retained-local-data");
    writeFileSync(retained, "preserve", { mode: 0o600 });
    symlinkSync(retained, worker);
    await assert.rejects(
      manager.enable(process.execPath),
      /unsafe_runner_worker/,
    );
    rmSync(worker);
    writeFileSync(worker, "// old interrupted install", { mode: 0o600 });
    assert.equal(await manager.enable(process.execPath), "running");
    assert.deepEqual(readFileSync(worker), readFileSync(bundledWorker));
    assert.equal(readFileSync(retained, "utf8"), "preserve");
    const store = await openBackgroundRunnerPreview(
      join(storage, "preview-jobs.sqlite"),
    );
    t.after(async () => await store.close());

    const operation = "fixture_progress";
    const scope = "mcp:status:read";
    type Definition = NonNullable<ReturnType<typeof backgroundOperations.get>>;
    const operations = backgroundOperations as Map<string, Definition>;
    assert.equal(operations.size, 0);
    operations.set(operation, {
      scope,
      parse(input) {
        if (
          !input ||
          typeof input !== "object" ||
          Object.keys(input).length !== 1
        )
          return;
        const requestId = (input as { requestId?: unknown }).requestId;
        if (
          typeof requestId !== "string" ||
          !/^[a-z0-9-]{1,60}$/.test(requestId)
        )
          return;
        return {
          name: operation,
          input: { requestId },
          parseResult: () => undefined,
        };
      },
      formatResult(result) {
        return {
          content: [{ type: "text", text: "Preview sample only." }],
          structuredContent: result as Record<string, unknown>,
        };
      },
    });
    t.after(() => operations.delete(operation));
    const adapter: NonNullable<ToolServices["hub"]> = {
      projectScopedFiles: false,
      localOrigin: () => undefined,
      statusCredential: () => undefined,
      async submitBackgroundJob(subject, work) {
        if (work.name !== operation || typeof work.input.requestId !== "string")
          return;
        const job = await store.submit(subject, work.input.requestId);
        if (!job) return;
        // Submissions acknowledge the saved job; the separate result tool supplies its current state.
        return {
          jobId: job.id,
          operation,
          status: job.status === "queued" ? "queued" : "running",
        };
      },
      async backgroundJobResult(subject, id) {
        const job = await store.get(subject, id);
        if (!job) return;
        if (job.status === "running" || job.status === "queued")
          return {
            operation,
            status: job.status,
            progress: {
              percent: job.progress,
              latestOutput: job.output ?? undefined,
            },
          };
        return {
          operation,
          status: job.status === "interrupted" ? "failed" : job.status,
          result: {
            progress: job.progress,
            starts: job.starts,
            output: job.output,
          },
        };
      },
    };
    const issuer = "https://runner-smoke.invalid";
    const resource = issuer + "/mcp";
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const bearer = (subject: string) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2m")
        .sign(privateKey);
    const owner = await bearer("owner");
    const other = await bearer("other");
    const startHub = async () => {
      const server = createMcpServer({
        resource,
        issuer,
        allowedSubjects: ["owner", "other"],
        resolveKey: async () => publicKey,
        services: { hub: adapter },
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      };
      t.after(close);
      return {
        close,
        async call(name: string, args: object, token = owner) {
          const response = await fetch(
            "http://127.0.0.1:" + address.port + "/mcp",
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + token,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              }),
              signal: AbortSignal.timeout(2500),
            },
          );
          assert.equal(response.status, 200);
          return (await response.json()).result;
        },
      };
    };
    let hub = await startHub();
    const submit = (requestId: string) =>
      hub.call("start_background_job", { operation, input: { requestId } });
    const status = (jobId: string, token = owner) =>
      hub.call("background_job_result", { jobId }, token);
    const a = (await submit("sample-one")).structuredContent.jobId;
    const b = (await submit("sample-two")).structuredContent.jobId;
    const c = (await submit("sample-three")).structuredContent.jobId;
    assert.equal(new Set([a, b, c]).size, 3);
    const wait = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 120; i++) {
        if (await check()) return;
        await sleep(100);
      }
      assert.fail("Timed out waiting for the preview service.");
    };
    await wait(
      async () =>
        (await store.get("owner", a))?.status === "running" &&
        (await store.get("owner", b))?.status === "running",
    );
    assert.equal((await status(c)).structuredContent.status, "queued");
    assert.equal((await hub.call("help", {})).isError, undefined);
    const before = (await status(a)).structuredContent.progress.percent;
    await hub.close();
    await wait(
      async () => Number((await store.get("owner", a))?.progress) > before,
    );
    hub = await startHub();
    assert.ok((await status(a)).structuredContent.progress.percent > before);
    assert.equal((await status(a, other)).isError, true);
    assert.equal((await submit("sample-one")).structuredContent.jobId, a);

    const state = await manager.disable();
    assert.equal(state, "draining");
    assert.equal((await submit("after-disable")).isError, true);
    await wait(
      async () =>
        (await store.get("owner", a))?.status === "complete" &&
        (await store.get("owner", b))?.status === "complete",
    );
    for (const id of [a, b]) {
      const result = (await status(id)).structuredContent;
      assert.equal(result.progress, 100);
      assert.equal(result.starts, 1);
    }
    assert.equal((await status(c)).structuredContent.status, "queued");
    assert.equal((await store.get("owner", c))?.starts, 0);
    for (let i = 0; i < 20 && (await manager.status()) !== "stopped"; i++)
      await sleep(125);
    assert.equal(await manager.status(), "stopped");
    const check = () => control("is-enabled", unitName);
    assert.throws(
      check,
      (e: unknown) => (e as { stdout?: string }).stdout?.trim() === "disabled",
    );
  },
);
