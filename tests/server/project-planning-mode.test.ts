import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";

test("server-owned planning and design modes reject file mutations but allow project notes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-planning-policy-"));
  const projects = await openProjectStore(join(dir, "projects.sqlite"));
  const hub = createHub(
    {},
    { enableFileWrites: true, enableFileEdits: true, enableFileDeletes: true },
  );
  await hub.listen();
  t.after(async () => {
    await projects.close();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const issuer = "https://issuer.invalid";
  const resource = "https://resource.invalid/mcp";
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const bearer = await new SignJWT({
    scope:
      "mcp:status:read mcp:projects:read mcp:projects:write mcp:files:write mcp:files:edit mcp:files:delete",
  })
    .setIssuer(issuer)
    .setAudience(resource)
    .setSubject("fixture")
    .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
    .setIssuedAt()
    .setExpirationTime("2 minutes")
    .sign(privateKey);

  for (const mode of [undefined, "plan", "design"] as const) {
    const app = createMcpServer({
      issuer,
      resource,
      allowedSubject: "fixture",
      resolveKey: async () => publicKey,
      services: { projects, hub },
      enableFileWrites: true,
      enableFileEdits: true,
      enableFileDeletes: true,
      ...(mode === undefined ? {} : { projectWorkflowMode: mode }),
    });
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const request = async (method: string, params: object = {}) => {
        const response = await fetch(base + "/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer " + bearer,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-hooshix-project-mode": "execute",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(2500),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        return result.result ?? (result.error ? { isError: true } : undefined);
      };
      const scopes = (
        await (
          await fetch(base + "/.well-known/oauth-protected-resource/mcp")
        ).json()
      ).scopes_supported;
      const names = (await request("tools/list")).tools.map(
        (tool: { name: string }) => tool.name,
      );
      const mutedScopes = [
        "mcp:files:write",
        "mcp:files:edit",
        "mcp:files:delete",
      ];
      const mutedTools = [
        "write_file",
        "write_file_transfer",
        "write_uploaded_file",
        "edit_file",
        "delete_file",
      ];
      if (!mode) {
        assert.ok(scopes.includes("mcp:files:write"));
        assert.ok(names.includes("write_file"));
        continue;
      }
      mutedScopes.forEach((value) => assert.ok(!scopes.includes(value)));
      mutedTools.forEach((value) => assert.ok(!names.includes(value)));
      for (const name of mutedTools) {
        const rejected = await request("tools/call", {
          name,
          arguments: { path: "fixture.txt", text: "not written" },
        });
        assert.equal(rejected.isError, true);
      }
      const created = await request("tools/call", {
        name: "project_create",
        arguments: {
          name: "fixture " + mode,
          goal: "create notes only",
          requestId: "create-" + mode,
        },
      });
      const projectId = created.structuredContent.project.id;
      const task = await request("tools/call", {
        name: "task_upsert",
        arguments: {
          projectId,
          expectedRevision: 1,
          requestId: "task-" + mode,
          title: "Plan the work",
          status: "todo",
        },
      });
      assert.equal(task.structuredContent.revision, 2);
      const checkpoint = await request("tools/call", {
        name: "checkpoint_save",
        arguments: {
          projectId,
          expectedRevision: 2,
          requestId: "checkpoint-" + mode,
          summary: "Chose a design",
          nextStep: "Review before execution",
        },
      });
      assert.equal(checkpoint.structuredContent.revision, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("project-scoped MCP tools require both scopes and project memory remains readable offline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-scoped-offline-"));
  const projects = await openProjectStore(join(dir, "projects.sqlite"));
  const fixture = await projects.create("fixture", {
    name: "Offline fixture",
    goal: "Keep memory available",
    requestId: "offline",
  });
  if (fixture.kind !== "ok") assert.fail("Could not create fixture");
  const projectId = fixture.project.id;
  const { randomUUID } = await import("node:crypto");
  assert.equal(
    await projects.workspaces.bind(
      "fixture",
      {
        projectId,
        deviceBindingId: randomUUID(),
        folderGrantId: randomUUID(),
      },
      "execute",
    ),
    true,
  );
  const capabilities = {
    enableFileReads: true,
    enableFileWrites: true,
    enableFileEdits: true,
    enableFileListings: true,
    enableFileDeletes: true,
  };
  const hub = createHub(
    {},
    { ...capabilities, projectExecution: projects.workspaces },
  );
  await hub.listen();
  t.after(async () => {
    await hub.close();
    await projects.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const issuer = "https://issuer.invalid";
  const resource = "https://resource.invalid/mcp";
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const token = (scope: string) =>
    new SignJWT({ scope })
      .setIssuer(issuer)
      .setAudience(resource)
      .setSubject("fixture")
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuedAt()
      .setExpirationTime("2 minutes")
      .sign(privateKey);
  const fileScopes =
    "mcp:status:read mcp:files:read mcp:files:write mcp:files:edit mcp:files:list mcp:files:delete";
  const [yes, no] = await Promise.all([
    token(fileScopes + " mcp:projects:read"),
    token(fileScopes),
  ]);
  const server = createMcpServer({
    issuer,
    resource,
    allowedSubject: "fixture",
    resolveKey: async () => publicKey,
    services: { projects, hub },
    ...capabilities,
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const call = async (
      bearer: string,
      method: string,
      params: object = {},
    ) => {
      const res = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(2500),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };
    const tools = async (bearer: string) =>
      (await call(bearer, "tools/list")).tools.map(
        (tool: { name: string }) => tool.name,
      );
    const allowed = await tools(yes);
    const denied = await tools(no);
    for (const name of [
      "project_read_file",
      "project_write_file",
      "project_list_files",
      "project_edit_file",
      "project_delete_file",
      "project_find_files",
      "project_search_code",
      "project_tree",
    ]) {
      assert.ok(allowed.includes(name), name);
      assert.ok(!denied.includes(name), name);
    }
    for (const name of [
      "read_file",
      "write_file",
      "list_files",
      "edit_file",
      "delete_file",
      "terminal",
    ])
      assert.ok(!allowed.includes(name), name);
    const fileHelp = await call(yes, "tools/call", {
      name: "help",
      arguments: { goal: "files" },
    });
    assert.equal(fileHelp.structuredContent.workflow.available, true);
    const guidedFiles = fileHelp.structuredContent.tools.map(
      (tool: { name: string }) => tool.name,
    );
    assert.ok(guidedFiles.includes("project_read_file"));
    assert.ok(guidedFiles.includes("project_edit_file"));
    for (const name of [
      "project_find_files",
      "project_search_code",
      "project_tree",
    ])
      assert.ok(guidedFiles.includes(name), name);
    assert.ok(!guidedFiles.includes("read_file"));
    assert.ok(!guidedFiles.includes("terminal"));
    const memory = await call(yes, "tools/call", {
      name: "project_context",
      arguments: { projectId },
    });
    assert.equal(memory.structuredContent.project.id, projectId);
    const read = await call(yes, "tools/call", {
      name: "project_read_file",
      arguments: { projectId, path: "note.txt" },
    });
    assert.equal(read.isError, true);
    assert.equal(read.content[0].text, "device_unavailable");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
