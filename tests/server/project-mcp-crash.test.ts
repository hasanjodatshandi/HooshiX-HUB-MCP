import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { openProjectStore } from "../../out/server/project-store.js";

const issuer = "https://issuer.invalid";
const resource = "https://resource.invalid/mcp";
const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = await exportJWK(publicKey);
const bearer = await new SignJWT({
  scope: "mcp:status:read mcp:projects:read mcp:projects:write",
})
  .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
  .setIssuer(issuer)
  .setAudience(resource)
  .setSubject("fixture")
  .setIssuedAt()
  .setExpirationTime("2 minutes")
  .sign(privateKey);

test(
  "MCP task save is atomic across crashes and a lost response can be retried",
  { timeout: 12_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-crash-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "projects.sqlite");
    const original = await openProjectStore(path);
    const created = await original.create("fixture", {
      name: "fixture",
      goal: "durability",
      requestId: "create",
    });
    await original.close();
    assert.equal(created.kind, "ok");
    if (created.kind !== "ok") return;
    const args = {
      projectId: created.project.id,
      title: "durable task",
      status: "todo",
      expectedRevision: 1,
      requestId: "same-task",
    };
    const entry = new URL("../../out/mcp-server.js", import.meta.url).href;
    const storeEntry = new URL(
      "../../out/server/project-store.js",
      import.meta.url,
    ).href;
    const joseEntry = import.meta.resolve("jose");
    const script = `
    import { createMcpServer } from ${JSON.stringify(entry)};
    import { openProjectStore } from ${JSON.stringify(storeEntry)};
    import { importJWK } from ${JSON.stringify(joseEntry)};
    const [path, mode] = process.argv.slice(1);
    const key = await importJWK(${JSON.stringify(jwk)}, "ES256");
    const crash = () => process.kill(process.pid, "SIGKILL");
    const store = await openProjectStore(path, mode === "before" ? crash : Date.now);
    const projects = { ...store, async upsertTask(...args) {
      const result = await store.upsertTask(...args);
      if (mode === "after" && result.kind === "ok") crash();
      return result;
    } };
    const app = createMcpServer({
      issuer: ${JSON.stringify(issuer)}, resource: ${JSON.stringify(resource)},
      allowedSubject: "fixture", resolveKey: async () => key, services: { projects },
    });
    const server = app.listen(0, "127.0.0.1", () => console.log(server.address().port));
  `;
    async function launch(mode: "before" | "after" | "normal") {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, path, mode],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const exited = once(child, "exit");
      const lines = createInterface({ input: child.stdout });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (part) => {
        stderr = (stderr + part).slice(-2000);
      });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        lines.close();
      });
      const port = await Promise.race([
        once(lines, "line").then(([line]) => Number(line)),
        exited.then(() => {
          throw new Error("Fixture exited before listening: " + stderr);
        }),
      ]);
      assert.ok(port > 0);
      return {
        async call(name: string, value: object) {
          const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
            method: "POST",
            headers: {
              authorization: "Bearer " + bearer,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: value },
            }),
            signal: AbortSignal.timeout(2500),
          });
          assert.equal(response.status, 200);
          return (await response.json()).result;
        },
        exited,
      };
    }
    const before = await launch("before");
    await assert.rejects(before.call("task_upsert", args));
    assert.deepEqual(await before.exited, [null, "SIGKILL"]);
    const checkBefore = await openProjectStore(path);
    try {
      assert.equal(
        (await checkBefore.getContext("fixture", args.projectId))
          ?.openTaskCount,
        0,
      );
      assert.equal(
        (await checkBefore.getContext("fixture", args.projectId))?.project
          .revision,
        1,
      );
    } finally {
      await checkBefore.close();
    }
    const after = await launch("after");
    await assert.rejects(after.call("task_upsert", args));
    assert.deepEqual(await after.exited, [null, "SIGKILL"]);
    const resumed = await launch("normal");
    const context = (
      await resumed.call("project_context", { projectId: args.projectId })
    ).structuredContent;
    assert.equal(context.openTaskCount, 1);
    assert.equal(context.project.revision, 2);
    const retried = (await resumed.call("task_upsert", args)).structuredContent;
    assert.equal(retried.id, context.tasks[0].id);
    assert.equal(retried.revision, 2);
  },
);
