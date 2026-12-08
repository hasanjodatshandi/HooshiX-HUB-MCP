import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { createHub } from "../../out/server/hub.js";
import { createPairTokenVerifier } from "../../out/server/pair-token.js";
import { isAccountId } from "../../out/server/account-access.js";
import { createMcpServer } from "../../out/mcp-server.js";

test("حساب تازه با دو توکن معتبر جداگانه، فقط وضعیت دستگاه خودش را می‌بیند", async () => {
  const subject = randomUUID(),
    other = randomUUID();
  const issuer = "https://issuer.invalid",
    resource = "https://hub.invalid/mcp";
  const pairAudience = "https://hub.invalid/pair/oauth";
  const keys = await generateKeyPair("ES256");
  const sign = (account: string, audience: string, scope: string) =>
    new SignJWT({ scope, azp: "hooshix-device" })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(account)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(keys.privateKey);
  const resolveKey = async () => keys.publicKey;
  const hub = createHub(
    {},
    {
      isAccountActive: isAccountId,
      freshStatusMs: 6500,
      verifyPairToken: createPairTokenVerifier({
        issuer,
        audience: pairAudience,
        clientId: "hooshix-device",
        resolveKey,
      }),
    },
  );
  const url = await hub.listen();
  const callHub = (path: string, token: string) =>
    fetch(url + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
  const app = createMcpServer({
    issuer,
    resource,
    resolveKey,
    isAccountActive: isAccountId,
    services: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const callMcp = (bearer: string, method: string, params = {}) =>
      fetch("http://127.0.0.1:" + address.port + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const mcpToken = await sign(subject, resource, "mcp:status:read");
    const pairToken = await sign(subject, pairAudience, "device:pair");
    assert.equal((await callHub("/pair/oauth", mcpToken)).status, 401);
    assert.equal((await callMcp(pairToken, "tools/list")).status, 401);
    const pairing = await callHub("/pair/oauth", pairToken);
    assert.equal(pairing.status, 200);
    const { deviceToken } = await pairing.json();
    assert.equal((await callHub("/poll", deviceToken)).status, 200);
    const list = await (await callMcp(mcpToken, "tools/list")).json();
    assert.deepEqual(
      list.result.tools.map((tool: { name: string }) => tool.name),
      ["device_status", "help"],
    );
    const state = async (token: string) =>
      (
        await (
          await callMcp(token, "tools/call", {
            name: "device_status",
            arguments: {},
          })
        ).json()
      ).result.content[0].text;
    assert.equal(await state(mcpToken), "Device status: ready.");
    assert.equal(
      await state(await sign(other, resource, "mcp:status:read")),
      "Device status: offline.",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await hub.close();
  }
});
