import { selfSignupFixture } from "./native-self-signup.ts";
import type { EmailActionMessage } from "../../out/native-auth/domain/email-actions.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { NativeAuthStore } from "../../out/native-auth/infrastructure/sqlite-store.js";
import {
  generateIdentityKeys,
  readIdentityKeys,
} from "../../out/native-auth/infrastructure/keys.js";
import { createNativeIdentity } from "../../out/native-auth/server.js";
import { openNativeAccountPolicy } from "../../out/native-auth/infrastructure/account-policy.js";
import type { IdentityConfig } from "../../out/native-auth/config.js";

test("self-registered account gets ChatGPT OAuth, status scope and durable refresh without admin grant", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-native-test-"));
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = "http://127.0.0.1:" + port;
  const prefix = "/oauth";
  const resource = origin + "/mcp";
  const callback = origin + "/test-callback";
  const cfg: IdentityConfig = {
    origin,
    prefix,
    issuer: origin + prefix,
    port,
    secure: false,
    dataDir: dir,
    allowRegistration: true,
    chatGptRedirects: [callback],
    approvalRedirects: [],
  };
  let store = await NativeAuthStore.open(dir);
  generateIdentityKeys(dir);
  const messages: EmailActionMessage[] = [];
  let { app } = createNativeIdentity(cfg, store, readIdentityKeys(dir), {
    emailSender: async (message) => {
      messages.push(message);
    },
  });
  server.on("request", (req, res) => app(req, res));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const password = "example-fixture-password-42";
  const admin = await store.addAccount(
    "admin@example.invalid",
    "Demo admin",
    password,
    true,
  );
  const cookies = new Map<string, string>();
  function address(path: string) {
    const u = new URL(path, origin);
    assert.equal(u.origin, origin, "test requests never leave loopback");
    return u;
  }
  async function call(
    path: string,
    form?: Record<string, string>,
    sameOrigin = true,
  ) {
    const headers = new Headers();
    if (cookies.size)
      headers.set(
        "cookie",
        [...cookies].map(([k, v]) => k + "=" + v).join("; "),
      );
    if (form && sameOrigin) headers.set("origin", origin);
    const r = await fetch(address(path), {
      redirect: "manual",
      headers,
      ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}),
    });
    for (const item of r.headers.getSetCookie()) {
      const first = item.split(";")[0]!,
        i = first.indexOf("=");
      if (i < 0) continue;
      if (/max-age=0(?:;|$)/i.test(item)) cookies.delete(first.slice(0, i));
      else cookies.set(first.slice(0, i), first.slice(i + 1));
    }
    return r;
  }
  const user = await selfSignupFixture(
    store,
    call,
    prefix,
    messages,
    "self-mcp@example.invalid",
    password,
  );
  const login = prefix + "/console/login";
  assert.equal((await call(prefix + "/console.css")).status, 200);
  assert.equal((await call(prefix + "/console/register")).status, 200);
  assert.equal(
    (await call(login, { email: user.email, password }, false)).status,
    403,
  );
  assert.equal(
    (await call(login, { email: user.email, password })).status,
    303,
  );
  assert.equal((await call(prefix + "/console/users")).status, 403);
  assert.equal((await call(prefix + "/console/logout", {})).status, 303);
  const discovery = await call(
    "/.well-known/oauth-authorization-server" + prefix,
  );
  assert.equal(discovery.status, 200);
  const discoveryBody = (await discovery.json()) as {
    issuer: string;
    code_challenge_methods_supported: string[];
    token_endpoint: string;
    jwks_uri: string;
    authorization_endpoint: string;
  };
  assert.equal(discoveryBody.issuer, cfg.issuer);
  assert.ok(discoveryBody.code_challenge_methods_supported.includes("S256"));
  const verifier = randomBytes(38).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const params = {
    client_id: "hooshix-chatgpt",
    redirect_uri: callback,
    response_type: "code",
    scope: "openid mcp:status:read mcp:terminal:shell",
    resource,
    state,
  };
  const missing = await call(
    discoveryBody.authorization_endpoint + "?" + new URLSearchParams(params),
  );
  assert.ok(
    missing.status === 400 ||
      new URL(
        missing.headers.get("location") ?? origin,
        origin,
      ).searchParams.has("error"),
    "missing PKCE must fail",
  );
  const auth = new URL(discoveryBody.authorization_endpoint);
  auth.search = new URLSearchParams({
    ...params,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  async function authorize(request: URL) {
    let r = await call(request.href);
    let code = "";
    for (let i = 0; i < 16; i++) {
      const location = r.headers.get("location");
      if (location) {
        const url = address(location);
        if (url.pathname === "/test-callback") {
          assert.equal(
            url.searchParams.get("state"),
            request.searchParams.get("state"),
          );
          code = url.searchParams.get("code") ?? "";
          break;
        }
        r = await call(url.href);
        continue;
      }
      const doc = await r.text();
      if (r.status === 200 && doc.includes('name="password"')) {
        r = await call(r.url, { email: user.email, password });
        continue;
      }
      if (r.status === 200 && doc.includes('name="choice"')) {
        assert.ok(!doc.includes("اجرای ترمینال"));
        assert.ok(doc.includes("تمدید اتصال بدون ورود مجدد"));
        r = await call(r.url, { choice: "allow" });
        continue;
      }
      assert.fail(
        "Unexpected OAuth interaction HTTP " +
          r.status +
          " at " +
          new URL(r.url).pathname +
          " " +
          doc.slice(0, 200),
      );
    }
    assert.ok(code, "authorization code delivered");
    return code;
  }
  const code = await authorize(auth);
  const wrong = await call(discoveryBody.token_endpoint, {
    grant_type: "authorization_code",
    code,
    client_id: "hooshix-chatgpt",
    redirect_uri: callback,
    code_verifier: randomBytes(38).toString("base64url"),
    resource,
  });
  assert.equal(wrong.status, 400);
  const response = await call(discoveryBody.token_endpoint, {
    grant_type: "authorization_code",
    code,
    client_id: "hooshix-chatgpt",
    redirect_uri: callback,
    code_verifier: verifier,
    resource,
  });
  assert.equal(response.status, 200);
  const issued = (await response.json()) as {
    access_token: string;
    refresh_token: string;
  };
  assert.ok(issued.refresh_token);
  const jwks = createLocalJWKSet(
    await (await call(discoveryBody.jwks_uri)).json(),
  );
  const token = await jwtVerify(issued.access_token, jwks, {
    issuer: cfg.issuer,
    audience: resource,
    typ: "at+jwt",
    algorithms: ["ES256"],
  });
  assert.equal(token.payload.sub, user.id);
  assert.equal(token.payload.scope, "mcp:status:read");
  assert.equal(
    (await call(login, { email: user.email, password })).status,
    303,
  );
  assert.equal((await call(prefix + "/console/logout", {}, false)).status, 403);
  const oldBrowserSession = new Map(
    [...cookies].filter(
      ([key]) => key === "_session" || key === "_session.sig",
    ),
  );
  assert.equal(oldBrowserSession.size, 2, "OAuth browser session exists");
  // The panel may be open in a separate browser from the OAuth client.
  for (const key of oldBrowserSession.keys()) cookies.delete(key);
  assert.equal((await call(prefix + "/console/logout", {})).status, 303);
  assert.equal((await call(prefix + "/console")).status, 303);
  // A stale browser must not resume a session invalidated by panel logout.
  for (const [key, value] of oldBrowserSession) cookies.set(key, value);
  const reconnect = new URL(auth);
  reconnect.searchParams.set("state", randomBytes(16).toString("base64url"));
  const result = await call(reconnect.href);
  const interaction = address(result.headers.get("location") ?? "/");
  assert.ok(interaction.pathname.startsWith(prefix + "/interaction/"));
  assert.match(await (await call(interaction.href)).text(), /name="password"/);

  await store.close();
  store = await NativeAuthStore.open(dir);
  app = createNativeIdentity(cfg, store, readIdentityKeys(dir)).app;
  const refreshed = await call(discoveryBody.token_endpoint, {
    grant_type: "refresh_token",
    client_id: "hooshix-chatgpt",
    refresh_token: issued.refresh_token,
    resource,
  });
  assert.equal(refreshed.status, 200);
  const grant = (await refreshed.json()) as {
    refresh_token: string;
    access_token: string;
  };
  assert.ok(
    grant.refresh_token && grant.refresh_token !== issued.refresh_token,
  );
  const access = (
    await jwtVerify(grant.access_token, jwks, {
      issuer: cfg.issuer,
      audience: resource,
    })
  ).payload;
  const policy = openNativeAccountPolicy(dir);
  t.after(() => policy.close());
  assert.equal(policy.isTokenCurrent(user.id, access.session_generation), true);
  assert.equal(
    (await call(login, { email: user.email, password })).status,
    303,
  );
  assert.equal((await call(prefix + "/console/revoke", {}, false)).status, 403);
  assert.equal((await call(prefix + "/console/revoke", {})).status, 303);
  assert.equal(
    policy.isTokenCurrent(user.id, access.session_generation),
    false,
  );
  assert.equal(policy.active(user.id), true);
  const revoked = await call(discoveryBody.token_endpoint, {
    grant_type: "refresh_token",
    client_id: "hooshix-chatgpt",
    refresh_token: grant.refresh_token,
    resource,
  });
  assert.equal(revoked.status, 400);
  const freshVerifier = randomBytes(38).toString("base64url");
  const freshAuth = new URL(auth);
  freshAuth.searchParams.set("state", randomBytes(16).toString("base64url"));
  freshAuth.searchParams.set(
    "code_challenge",
    createHash("sha256").update(freshVerifier).digest("base64url"),
  );
  const freshCode = await authorize(freshAuth);
  const fresh = await call(discoveryBody.token_endpoint, {
    grant_type: "authorization_code",
    code: freshCode,
    client_id: "hooshix-chatgpt",
    redirect_uri: callback,
    code_verifier: freshVerifier,
    resource,
  });
  assert.equal(fresh.status, 200);
  const freshToken = ((await fresh.json()) as { access_token: string })
    .access_token;
  const freshClaims = (
    await jwtVerify(freshToken, jwks, {
      issuer: cfg.issuer,
      audience: resource,
    })
  ).payload;
  assert.equal(freshClaims.session_generation, 1);
  assert.equal(
    policy.isTokenCurrent(user.id, freshClaims.session_generation),
    true,
  );
  await store.changePermissions(admin, user.id, [], false);
});
