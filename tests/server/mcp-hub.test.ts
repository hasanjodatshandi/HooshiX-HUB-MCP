import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createHub } from "../../out/server/hub.js";
import { createMcpServer } from "../../out/mcp-server.js";
import {
  createLocalDeviceFixture,
  createTestPairAuth,
} from "./local-device-fixture.ts";

test("توکن امضاشدهٔ MCP فقط دستگاه همان حساب را پیدا می‌کند", async () => {
  const hasan = randomBytes(32).toString("base64url"),
    parsa = randomBytes(32).toString("base64url");
  const auth = await createTestPairAuth();
  const hub = createHub(
    { hasan, parsa },
    { verifyPairToken: auth.verifyPairToken },
  );
  const origin = await hub.listen();
  const client = createLocalDeviceFixture(origin);
  const hasanDevice = await client.pair(await auth.tokenFor("hasan"));
  await client.poll(hasanDevice);
  const timer = setInterval(() => {
    void client.poll(hasanDevice).catch(() => undefined);
  }, 40);
  const issuer = "https://issuer.invalid",
    resource = "https://resource.invalid/mcp";
  const keys = await generateKeyPair("ES256");
  const app = createMcpServer({
    issuer,
    resource,
    allowedSubjects: ["hasan", "parsa"],
    resolveKey: async () => keys.publicKey,
    services: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    async function request(subject: string, args: object = {}) {
      const bearer = await new SignJWT({ scope: "mcp:status:read" })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2 minutes")
        .sign(keys.privateKey);
      return fetch("http://127.0.0.1:" + port + "/mcp", {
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
          params: { name: "device_status", arguments: args },
        }),
      });
    }
    assert.equal((await request("not-enrolled")).status, 403);
    const forgedDestination = await (
      await request("parsa", { deviceOwner: "hasan" })
    ).json();
    assert.ok(forgedDestination.result?.isError || forgedDestination.error);
    const text = async (subject: string) =>
      (await (await request(subject)).json()).result.content[0].text;
    assert.equal(await text("parsa"), "Device status: offline.");
    assert.equal(await text("hasan"), "Device status: ready.");
    clearInterval(timer);
    await sleep(50);
    await client.disconnect(hasanDevice);
    assert.equal(await text("hasan"), "Device status: offline.");
  } finally {
    clearInterval(timer);
    await new Promise((resolve) => server.close(resolve));
    await hub.close();
  }
});
