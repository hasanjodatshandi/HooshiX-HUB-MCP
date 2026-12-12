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

for (const projectScoped of [true, false]) {
  test(`MCP catalog, input validation and scopes work in ${projectScoped ? "project-scoped" : "generic"} mode`, async (t) => {
    const subject = "owner";
    const dir = mkdtempSync(join(tmpdir(), "hooshix-help-catalog-"));
    const projects = await openProjectStore(join(dir, "projects.sqlite"));
    const capabilities = {
      enableFileReads: true,
      enableFileWrites: true,
      enableFileEdits: true,
      enableFileDeletes: true,
      enableFileListings: true,
      enableTerminal: true,
    };
    const hub = createHub(
      { owner: "status-fixture" },
      {
        ...capabilities,
        ...(projectScoped ? { projectExecution: projects.workspaces } : {}),
        backgroundRunnerDb: ":memory:",
      },
    );
    await hub.listen();
    const issuer = "https://help-fixture.invalid";
    const resource = issuer + "/mcp";
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const scope =
      "mcp:status:read mcp:files:read mcp:files:write mcp:files:edit mcp:files:delete " +
      "mcp:files:list mcp:terminal:shell mcp:projects:read mcp:projects:write mcp:runner:run";
    const token = (scope: string) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2m")
        .sign(privateKey);
    const bearer = await token(scope);
    const restricted = await token("mcp:status:read");
    const server = createMcpServer({
      issuer,
      resource,
      allowedSubjects: [subject],
      resolveKey: async () => publicKey,
      services: { projects, hub },
      ...capabilities,
    }).listen(0, "127.0.0.1");
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await hub.close();
      await projects.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    async function rpc(method: string, params?: object, credential = bearer) {
      const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + credential,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.ok(data.result, JSON.stringify(data));
      return data.result;
    }
    const help = async (args: object) =>
      (await rpc("tools/call", { name: "help", arguments: args }))
        .structuredContent;
    const { tools: listed } = await rpc("tools/list");
    const catalog = (await help({})).tools;
    assert.equal(listed.length, projectScoped ? 45 : 33);
    const base = (await rpc("tools/list", {}, restricted)).tools;
    assert.deepEqual(
      base.map(({ name }: { name: string }) => name),
      ["device_status", "help"],
    );
    assert.deepEqual(
      catalog.map((tool: { name: string }) => tool.name),
      listed.map((tool: { name: string }) => tool.name),
    );
    const result = new Map<
      string,
      {
        description: string;
        approval: string;
        notes: string;
        examples: unknown[];
      }
    >();
    for (const { name, inputSchema } of listed) {
      const field = Object.keys(inputSchema.properties ?? {})[0];
      const malformed = await rpc("tools/call", {
        name,
        arguments: field ? { [field]: null } : { unexpected: null },
      });
      assert.equal(malformed.isError, true, name);
      assert.match(malformed.content[0].text, /Input validation error/, name);
      if (!base.some((tool: { name: string }) => tool.name === name)) {
        const denied = await rpc(
          "tools/call",
          { name, arguments: {} },
          restricted,
        );
        assert.equal(denied.isError, true, name);
        assert.match(denied.content[0].text, /not found/, name);
      }
      const { tool } = await help({ tool: name });
      assert.equal(tool.name, name);
      assert.ok(tool.description?.trim(), name);
      assert.ok(tool.inputSchema?.type, name);
      assert.ok(tool.approval?.trim(), name);
      assert.ok(tool.notes?.trim() && tool.notes !== tool.description, name);
      assert.ok(tool.examples?.length, name);
      result.set(name, tool);
    }
    if (projectScoped) {
      assert.match(
        result.get("project_apply_patch")!.approval,
        /No local confirmation prompt/,
      );
      assert.match(
        result.get("project_write_file")!.approval,
        /No local confirmation prompt/,
      );
    }
    assert.match(result.get("terminal")!.notes, /no allow-list and no sandbox/);
    assert.deepEqual(result.get("background_job_result")!.examples.length, 1);
  });
}
