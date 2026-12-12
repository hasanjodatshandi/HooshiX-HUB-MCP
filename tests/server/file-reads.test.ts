import { readFileOperation } from "../../out/server/tools/files/file-device-operation.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import fileReader from "../../out/extension/file-reader.cjs";
import { createHub } from "../../out/server/hub.js";
import { createMcpServer } from "../../out/mcp-server.js";

test("file reads require a separate scope and return through the enrolled device", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-read-test-"));
  const keys = await generateKeyPair("ES256");
  const issuer = "https://issuer.example.test";
  const resource = "https://hub.example.test/mcp";
  const hub = createHub(
    { alice: "fixture-a", bob: "fixture-b" },
    {
      enableFileReads: true,
      verifyPairToken: async (value) =>
        ({ "fixture-a": "alice", "fixture-b": "bob" })[
          value as "fixture-a" | "fixture-b"
        ] ?? null,
    },
  );
  const origin = await hub.listen();
  const app = createMcpServer({
    issuer,
    resource,
    allowedSubjects: ["alice", "bob"],
    enableFileReads: true,
    resolveKey: async () => keys.publicKey,
    services: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    const post = (path: string, key: string, body?: object) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    async function enroll(key: string) {
      // Pairing without an optional JSON body lets the hub create the device key.
      const res = await fetch(origin + "/pair/oauth", {
        method: "POST",
        headers: { authorization: "Bearer " + key },
      });
      assert.equal(res.status, 200);
      const { deviceToken } = await res.json();
      assert.equal((await post("/poll", deviceToken)).status, 200);
      return deviceToken as string;
    }
    const alice = await enroll("fixture-a");
    const bob = await enroll("fixture-b");
    async function rpc(
      subject: string,
      scope: string,
      method: string,
      params = {},
    ) {
      const token = await new SignJWT({ scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2 minutes")
        .sign(keys.privateKey);
      const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const basic = "mcp:status:read";
    const fileScope = basic + " mcp:files:read";
    const statusOnly = await rpc("alice", basic, "tools/list");
    assert.deepEqual(
      statusOnly.result.tools.map((tool: { name: string }) => tool.name),
      ["device_status", "help"],
    );
    const fileTools = await rpc("alice", fileScope, "tools/list");
    assert.ok(
      fileTools.result.tools.some(
        (tool: { name: string }) => tool.name === "read_file",
      ),
    );
    await writeFile(join(root, "README.md"), "fixture from Alice");
    const pending = rpc("alice", fileScope, "tools/call", {
      name: "read_file",
      arguments: { path: "README.md" },
    });
    const { job } = await (await post("/jobs/next", alice)).json();
    assert.equal(job.operation.input.path, "README.md");
    const chunk = await fileReader.readApprovedFile(
      root,
      job.operation.input.path,
      job.operation.input.offset,
      job.operation.input.chunkBytes,
    );
    assert.equal(
      (
        await post("/jobs/result", bob, {
          id: job.id,
          text: "wrong device",
          nextOffset: null,
        })
      ).status,
      404,
    );
    assert.equal(
      (await post("/jobs/result", alice, { id: job.id, ...chunk })).status,
      200,
    );
    assert.equal((await pending).result.content[0].text, "fixture from Alice");
    assert.equal(
      (await post("/jobs/result", alice, { id: job.id, ...chunk })).status,
      404,
    );
    const large = "a".repeat(32_767) + "ژ" + "b".repeat(20);
    await writeFile(join(root, "large.md"), large);
    const first = await fileReader.readApprovedFile(root, "large.md");
    assert.equal(first.nextOffset, 32_767);
    assert.ok(first.nextOffset !== null);
    const second = await fileReader.readApprovedFile(
      root,
      "large.md",
      first.nextOffset,
    );
    assert.equal(first.text + second.text, large);
    assert.equal(second.nextOffset, null);
    assert.deepEqual(
      await fileReader.readApprovedFile(root, "large.md", 0, 32_768),
      first,
    );
    const start = () =>
      rpc("alice", fileScope, "tools/call", {
        name: "read_file",
        arguments: { path: "large.md" },
      });
    const firstCall = start();
    const firstJob = (await (await post("/jobs/next", alice)).json()).job;
    assert.equal(firstJob.operation.input.offset, 0);
    assert.equal(
      (await post("/jobs/result", alice, { id: firstJob.id, ...first })).status,
      200,
    );
    const firstReply = (await firstCall).result.structuredContent;
    assert.equal(firstReply.nextOffset, 32_767);
    const nextCall = rpc("alice", fileScope, "tools/call", {
      name: "read_file",
      arguments: { path: "large.md", offset: firstReply.nextOffset },
    });
    const secondJob = (await (await post("/jobs/next", alice)).json()).job;
    assert.equal(secondJob.operation.input.offset, firstReply.nextOffset);
    assert.equal(
      (await post("/jobs/result", alice, { id: secondJob.id, ...second }))
        .status,
      200,
    );
    const lastReply = (await nextCall).result.structuredContent;
    assert.equal(firstReply.text + lastReply.text, large);
    assert.equal(lastReply.nextOffset, null);
    const fileOnly = await rpc("alice", fileScope, "tools/list");
    assert.deepEqual(
      fileOnly.result.tools.map((tool: { name: string }) => tool.name).sort(),
      ["device_status", "help", "read_file"],
    );
    assert.equal(
      await hub.submitBackgroundJob?.(
        "alice",
        readFileOperation("README.md", 0, 32_768),
      ),
      undefined,
    );
    await assert.rejects(fileReader.readApprovedFile(root, "missing.md"));
    await assert.rejects(fileReader.readApprovedFile(root, ".env"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.close();
    await rm(root, { force: true, recursive: true });
  }
});
