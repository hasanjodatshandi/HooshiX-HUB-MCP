import type { AddressInfo } from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpAccess } from "../../out/mcp-access.js";
const resource = "https://resource.invalid/mcp";
const issuer = "https://issuer.invalid";
const approved = "fixture-user";
const { publicKey, privateKey } = await generateKeyPair("ES256");
const { privateKey: foreignKey } = await generateKeyPair("ES256");
const access = createMcpAccess({
  issuer,
  resource,
  allowedSubject: approved,
  resolveKey: async () => publicKey,
});
type TokenOptions = {
  iss?: string;
  aud?: string;
  sub?: string;
  scope?: string;
  exp?: string | number;
  typ?: string;
  key?: typeof privateKey;
};
const mint = ({
  iss = issuer,
  aud = resource,
  sub = approved,
  scope = "mcp:status:read",
  exp = "2 minutes",
  typ = "at+jwt",
  key = privateKey,
}: TokenOptions = {}) =>
  new SignJWT({ scope })
    .setProtectedHeader({ alg: "ES256", typ })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);
test("resource points to exact issuer and read-only scope", () =>
  assert.deepEqual(access.metadata, {
    resource,
    authorization_servers: [issuer],
    scopes_supported: ["mcp:status:read"],
  }));
test("missing token is denied", async () =>
  assert.equal((await access.check(undefined)).status, 401));
test("approved identity can access status", async () =>
  assert.equal((await access.check("Bearer " + (await mint()))).status, 200));
test("a revoked session gets an OAuth reauthentication challenge", async () => {
  let generation = 0;
  const gate = createMcpAccess({
    issuer,
    resource,
    allowedSubject: approved,
    resolveKey: async () => publicKey,
    isTokenCurrent: (_id, signedGeneration) =>
      (signedGeneration ?? 0) === generation,
  });
  const authorization = "Bearer " + (await mint());
  assert.equal((await gate.check(authorization)).status, 200);
  generation++;
  const revoked = await gate.check(authorization);
  assert.equal(revoked.status, 401);
  if (revoked.status === 401)
    assert.match(revoked.challenge, /error="invalid_token"/);
});
test("offline access permits renewal only and never grants MCP access", async () => {
  const enabled = createMcpAccess({
    issuer,
    resource,
    allowedSubject: approved,
    resolveKey: async () => publicKey,
    enableOfflineAccess: true,
  });
  assert.deepEqual(enabled.metadata.scopes_supported, [
    "offline_access",
    "mcp:status:read",
  ]);
  const check = async (options: TokenOptions) =>
    (await enabled.check("Bearer " + (await mint(options)))).status;
  assert.equal(await check({ scope: "offline_access" }), 403);
  const scope = "offline_access mcp:status:read";
  assert.equal(await check({ scope }), 200);
  assert.equal(await check({ scope, exp: 1 }), 401);
  assert.equal(await check({ scope, typ: "Offline" }), 401);
});
for (const [label, opts, status] of [
  ["wrong issuer", { iss: "https://other.invalid" }, 401],
  ["wrong audience", { aud: "https://other.invalid/mcp" }, 401],
  ["wrong key", { key: foreignKey }, 401],
  ["expired token", { exp: 1 }, 401],
  ["wrong token type", { typ: "JWT" }, 401],
  ["missing expected scope", { scope: "other" }, 403],
  ["wrong user", { sub: "other" }, 403],
] satisfies [string, TokenOptions, number][])
  test(label, async () =>
    assert.equal(
      (await access.check("Bearer " + (await mint(opts)))).status,
      status,
    ),
  );
test("HTTP fixture checks access before status handler", async () => {
  const { createServer } = await import("node:http");
  let handled = 0;
  const server = createServer(async (req, res) => {
    const gate = await access.check(req.headers.authorization);
    res.statusCode = gate.status;
    if (gate.status !== 200) {
      res.setHeader("WWW-Authenticate", gate.challenge);
      res.end();
      return;
    }
    handled++;
    res.end("preview-status");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url =
      "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp";
    let r = await fetch(url);
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata=/);
    assert.equal(handled, 0);
    r = await fetch(url, {
      headers: {
        authorization: "Bearer " + (await mint({ sub: "other-fixture-user" })),
      },
    });
    assert.equal(r.status, 403);
    assert.equal(handled, 0);
    r = await fetch(url, {
      headers: { authorization: "Bearer " + (await mint()) },
    });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "preview-status");
    assert.equal(handled, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
