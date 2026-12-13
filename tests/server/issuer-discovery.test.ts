import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { attachIssuerDiscovery } from "../../out/server/issuer-discovery.js";

test("issuer discovery publishes only the supported scopes and rejects a different issuer", async () => {
  const app = express();
  const issuer = "https://hub.example.invalid/realms/test";
  let metadata = {
    issuer,
    code_challenge_methods_supported: ["plain", "S256"],
    registration_endpoint: "https://hub.example.invalid/register",
    userinfo_endpoint: "https://hub.example.invalid/userinfo",
    token_endpoint_auth_methods_supported: ["client_secret_basic"],
    scopes_supported: ["offline_access"],
    grant_types_supported: ["authorization_code", "refresh_token"],
  };
  attachIssuerDiscovery(app, {
    realm: "/realms/test",
    issuer,
    request: async () => Response.json(metadata),
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    for (const path of [
      "/realms/test/.well-known/openid-configuration",
      "/.well-known/oauth-authorization-server/realms/test",
    ]) {
      const result = await fetch(origin + path);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "no-store");
      const data = await result.json();
      assert.equal(data.issuer, issuer);
      assert.deepEqual(data.scopes_supported, ["openid", "mcp:status:read"]);
      assert.deepEqual(data.code_challenge_methods_supported, ["S256"]);
      assert.deepEqual(data.token_endpoint_auth_methods_supported, ["none"]);
      assert.equal(data.registration_endpoint, undefined);
      assert.equal(data.userinfo_endpoint, undefined);
    }
    metadata = { ...metadata, issuer: "https://wrong.example.invalid" };
    assert.equal(
      (await fetch(origin + "/realms/test/.well-known/openid-configuration"))
        .status,
      503,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("offline discovery requires support for both scope and refresh grant", async () => {
  const app = express();
  const issuer = "https://hub.example.invalid/realms/test";
  const metadata = {
    issuer,
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["offline_access"],
    grant_types_supported: ["authorization_code"],
  };
  attachIssuerDiscovery(app, {
    realm: "/realms/test",
    issuer,
    enableOfflineAccess: true,
    request: async () => Response.json(metadata),
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/realms/test/.well-known/openid-configuration`;
    assert.equal((await fetch(url)).status, 503);
    metadata.grant_types_supported.push("refresh_token");
    metadata.scopes_supported = ["openid"];
    assert.equal((await fetch(url)).status, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
