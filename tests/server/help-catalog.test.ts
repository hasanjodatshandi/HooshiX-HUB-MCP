import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";

test("Help covers every tool in a full live-style HooshiX catalog", async (t) => {
  const subject = "owner";
  const dir = mkdtempSync(join(tmpdir(), "hooshix-help-catalog-"));
  const projects = openProjectStore(join(dir, "projects.sqlite"));
  const capabilities = {
    enableFileReads: true, enableFileWrites: true, enableFileEdits: true,
    enableFileDeletes: true, enableFileListings: true, enableTerminal: true,
  };
  const hub = createHub({ owner: "status-fixture" }, {
    ...capabilities, projectExecution: projects.workspaces, backgroundRunnerDb: ":memory:",
  });
  await hub.listen();
  const issuer = "https://help-fixture.invalid";
  const resource = issuer + "/mcp";
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const scope = "mcp:status:read mcp:files:read mcp:files:write mcp:files:edit mcp:files:delete " +
    "mcp:files:list mcp:terminal:shell mcp:projects:read mcp:projects:write mcp:runner:run";
  const bearer = await new SignJWT({ scope }).setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
    .setIssuer(issuer).setAudience(resource).setSubject(subject).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  const server = createMcpServer({
    issuer, resource, allowedSubjects: [subject], resolveKey: async () => publicKey, services: { projects, hub }, ...capabilities,
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.close();
    projects.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  async function rpc(method: string, params?: object) {
    const response = await fetch("http://127.0.0.1:" + address!.port + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + bearer, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.ok(data.result, JSON.stringify(data));
    return data.result;
  }
  const help = async (args: object) => (await rpc("tools/call", { name: "help", arguments: args })).structuredContent;
  const { tools: listed } = await rpc("tools/list");
  const catalog = (await help({})).tools;
  assert.equal(listed.length, 46);
  assert.deepEqual(catalog.map((tool: {name: string}) => tool.name), listed.map((tool: {name: string}) => tool.name));
  const result = new Map<string, { description: string; approval: string; notes: string; examples: unknown[] }>();
  for (const { name } of listed) {
    const { tool } = await help({ tool: name });
    assert.equal(tool.name, name);
    assert.ok(tool.description?.trim(), name);
    assert.ok(tool.inputSchema?.type, name);
    assert.ok(tool.approval?.trim(), name);
    assert.ok(tool.notes?.trim() && tool.notes !== tool.description, name);
    assert.ok(tool.examples?.length, name);
    result.set(name, tool);
  }
  const build = result.get("start_project_build_test")!;
  assert.match(build.description, /Linux or Windows/);
  assert.match(build.notes, /ordinary user/);
  assert.match(build.approval, /Prior local approval/);
  assert.match(result.get("project_apply_patch")!.approval, /Local VS Code confirmation/);
  assert.match(result.get("project_write_file")!.approval, /skip the prompt/);
  assert.match(result.get("terminal_execute")!.notes, /separate from direct Runner builds/);
  assert.deepEqual(result.get("background_job_result")!.examples.length, 1);
});
