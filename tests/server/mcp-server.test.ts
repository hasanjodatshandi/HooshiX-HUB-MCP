import type { AddressInfo } from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";

const resource = "https://resource.invalid/mcp";
const issuer = "https://issuer.invalid";
const allowedSubject = "fixture-user";
const { publicKey, privateKey } = await generateKeyPair("ES256");
const app = createMcpServer({
  issuer,
  resource,
  allowedSubject,
  resolveKey: async () => publicKey,
});
async function token(subject = allowedSubject) {
  return new SignJWT({ scope: "mcp:status:read" })
    .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(resource)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("2 minutes")
    .sign(privateKey);
}

test("protected MCP advertises its issuer, rejects unauthorized requests and lists only status", async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const metadata = await (
      await fetch(base + "/.well-known/oauth-protected-resource/mcp")
    ).json();
    assert.deepEqual(metadata, {
      resource,
      authorization_servers: [issuer],
      scopes_supported: ["mcp:status:read"],
    });
    const request = async (
      value: string | undefined,
      method: string,
      params: object,
    ) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (value) headers.authorization = "Bearer " + value;
      return fetch(base + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    };
    const no = await request(undefined, "tools/list", {});
    assert.equal(no.status, 401);
    assert.match(
      no.headers.get("www-authenticate") ?? "",
      /resource_metadata=/,
    );
    const wrong = await request(await token("other-user"), "tools/list", {});
    assert.equal(wrong.status, 403);
    const approved = await token();
    const list = await request(approved, "tools/list", {});
    assert.equal(list.status, 200);
    assert.deepEqual(
      (await list.json()).result.tools.map(
        (tool: { name: string }) => tool.name,
      ),
      ["device_status", "help"],
    );
    const state = await request(approved, "tools/call", {
      name: "device_status",
      arguments: {},
    });
    assert.equal(state.status, 200);
    assert.equal(
      (await state.json()).result.content[0].text,
      "Device status: unreachable.",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
