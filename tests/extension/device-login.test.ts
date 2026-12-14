import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createPairTokenVerifier } from "../../out/server/pair-token.js";
import { createHub } from "../../out/server/hub.js";
import { openDeviceStore } from "../../out/server/device-store.js";
import { deviceInstallationId } from "../../out/extension/infrastructure/device-installation.cjs";
import loginModule from "../../out/extension/device-login.cjs";

const issuer = "https://login.invalid/realms/test";
const clientId = "test-extension";
const response = (data: unknown, status = 200) =>
  Response.json(data, { status });
const deviceResponse = {
  device_code: "test-device-code",
  user_code: "ABCD-EFGH",
  expires_in: 60,
  interval: 2,
  verification_uri: issuer + "/device",
};
test("OAuth waits for approval and honors slow_down", async () => {
  let now = 100;
  const intervals: number[] = [];
  let requests = 0;
  const login = loginModule.createDeviceLogin({
    issuer,
    clientId,
    now: () => now,
    wait: async (delay = 0, value) => {
      intervals.push(delay);
      now += delay;
      return value!;
    },
    fetcher: async (target: RequestInfo | URL, options?: RequestInit) => {
      assert.ok(typeof target === "string");
      assert.ok(options?.body instanceof URLSearchParams);
      assert.equal(options.redirect, "error");
      assert.equal(options.body.get("client_id"), clientId);
      assert.equal(options.body.has("client_secret"), false);
      if (target.endsWith("/auth/device")) return response(deviceResponse);
      assert.equal(options.body.get("device_code"), "test-device-code");
      requests++;
      if (requests === 1)
        return response({ error: "authorization_pending" }, 400);
      if (requests === 2) return response({ error: "slow_down" }, 400);
      return response({ access_token: "fixture-only", token_type: "Bearer" });
    },
  });
  const session = await login.start();
  assert.equal(session.verificationUrl, issuer + "/device");
  assert.equal(await login.finish(session), "fixture-only");
  assert.deepEqual(intervals, [2000, 2000, 7000]);
});

test("OAuth rejects external verification URLs and stops after denial", async () => {
  const bad = loginModule.createDeviceLogin({
    issuer,
    clientId,
    fetcher: async () =>
      response({
        ...deviceResponse,
        verification_uri: "https://other.invalid/device",
      }),
  });
  await assert.rejects(bad.start(), /outside/);
  const denied = loginModule.createDeviceLogin({
    issuer,
    clientId,
    wait: async (_delay, value) => value!,
    fetcher: async (target) => {
      assert.ok(typeof target === "string");
      return target.endsWith("/auth/device")
        ? response(deviceResponse)
        : response({ error: "access_denied" }, 400);
    },
  });
  await assert.rejects(denied.finish(await denied.start()), /denied/);
});

test("hub enrolls only the signed device audience and rejects replay", async () => {
  const keys = await generateKeyPair("ES256");
  const audience = "urn:hooshix:device-pair";
  const verifyPairToken = createPairTokenVerifier({
    issuer,
    audience,
    clientId,
    resolveKey: async () => keys.publicKey,
  });
  const hub = createHub(
    { fixture: randomBytes(32).toString("base64url") },
    { verifyPairToken },
  );
  const url = await hub.listen();
  try {
    async function sign({
      aud = audience,
      azp = clientId,
      sub = "fixture",
      scope = "device:pair",
    } = {}) {
      return new SignJWT({ azp, scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setSubject(sub)
        .setAudience(aud)
        .setIssuedAt()
        .setJti(randomUUID())
        .setExpirationTime("1 minute")
        .sign(keys.privateKey);
    }
    const pair = (token: string) =>
      fetch(url + "/pair/oauth", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
      });
    for (const opts of [
      { aud: "urn:mcp" },
      { azp: "chatgpt" },
      { sub: "other" },
      { scope: "mcp:status:read" },
    ]) {
      assert.equal((await pair(await sign(opts))).status, 401);
    }
    const token = await sign();
    const [a, b] = await Promise.all([pair(token), pair(token)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 401]);
    const good = a.ok ? a : b;
    const { deviceToken } = await good.json();
    assert.equal(
      (
        await fetch(url + "/poll", {
          method: "POST",
          headers: { authorization: "Bearer " + deviceToken },
        })
      ).status,
      200,
    );
  } finally {
    await hub.close();
  }
});

test("ثبت با کلید دستگاه بدون نیاز به بازپخش توکن قابل بازخوانی است", async () => {
  let used = false;
  const verifyPairToken = async () => {
    if (used) return null;
    used = true;
    return "fixture";
  };
  const makeKey = () => randomBytes(32).toString("base64url");
  const hub = createHub({ fixture: makeKey() }, { verifyPairToken });
  const url = await hub.listen();
  try {
    const key = makeKey();
    async function use(
      path: string,
      credential: string,
      body?: { deviceKey: string },
    ) {
      const headers = new Headers({ authorization: "Bearer " + credential });
      if (body) headers.set("content-type", "application/json");
      return fetch(url + path, {
        method: "POST",
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    }
    const code = makeKey();
    const enrolled = await use("/pair/oauth", code, { deviceKey: key });
    assert.equal(enrolled.status, 200); // Intentionally leave the enrollment response body unread.
    assert.equal((await use("/poll", key)).status, 200);
    assert.equal((await use("/poll", makeKey())).status, 401);
    assert.equal(
      (await use("/pair/oauth", code, { deviceKey: key })).status,
      401,
    );
  } finally {
    await hub.close();
  }
});

test("registrations from the same VS Code installation replace each other, including after revocation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-installation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [first, second] = await Promise.all([
    deviceInstallationId(dir),
    deviceInstallationId(dir),
  ]);
  assert.equal(first, second);
  const otherInstallation = randomBytes(32).toString("base64url");
  const owner = randomUUID();
  const path = join(dir, "devices.json");
  const store = openDeviceStore(path, [owner], { initialize: true });
  let generation = 0;
  const hub = createHub(
    { [owner]: "status" },
    {
      deviceStore: store,
      sessionGeneration: () => generation,
      verifyPairToken: async (proof) => ({
        account: owner,
        generation: Number(proof),
      }),
    },
  );
  const origin = await hub.listen();
  t.after(() => hub.close());
  const post = (route: string, key: string, body?: object) =>
    fetch(origin + route, {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  async function enroll(
    installationId: string,
    authorizedGeneration = generation,
  ) {
    const key = randomBytes(32).toString("base64url");
    const response = await post("/pair/oauth", String(authorizedGeneration), {
      deviceKey: key,
      deviceName: "Shared hostname",
      installationId,
    });
    return { key, response };
  }
  const [a, b] = await Promise.all([enroll(first), enroll(second)]);
  assert.equal(a.response.status, 200);
  assert.equal(b.response.status, 200);
  const accepted = await Promise.all(
    [a, b].map(({ key }) => post("/poll", key)),
  );
  assert.deepEqual(accepted.map((r) => r.status).sort(), [200, 401]);
  assert.equal(hub.listDevices(owner).length, 1);
  assert.equal((await enroll(otherInstallation)).response.status, 200);
  assert.equal(hub.listDevices(owner).length, 2);
  assert.equal(openDeviceStore(path, [owner]).entries().length, 2);

  generation++;
  assert.equal(hub.listDevices(owner).length, 0);
  assert.equal((await enroll(first, 0)).response.status, 401);
  const fresh = await enroll(first);
  assert.equal(fresh.response.status, 200);
  assert.equal((await post("/poll", fresh.key)).status, 200);
  assert.equal(openDeviceStore(path, [owner]).entries().length, 1);
});

test("افزونه پس از گم شدن پاسخ، ثبت را بدون ارسال دوبارهٔ توکن تأیید می‌کند", async () => {
  const { default: clientModule } = await import(
    "../../out/extension/device-client.cjs"
  );
  const makeKey = () => randomBytes(32).toString("base64url");
  let calls = 0;
  const hub = createHub(
    { fixture: makeKey() },
    {
      verifyPairToken: async () => {
        calls++;
        return "fixture";
      },
    },
  );
  const url = await hub.listen();
  const origin = "https://hub.example.test";
  const nativeFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (target, options) => {
      assert.ok(typeof target === "string" && target.startsWith(origin + "/"));
      const response = await nativeFetch(
        url + target.slice(origin.length),
        options,
      );
      if (target === origin + "/pair/oauth" && response.ok) {
        await response.arrayBuffer();
        throw new DOMException("fixture lost its response", "TimeoutError");
      }
      return response;
    };
    assert.throws(() =>
      clientModule.createDeviceClient(url, origin + "/realm"),
    );
    assert.throws(() =>
      clientModule.createDeviceClient(
        origin,
        "https://other.example.test/realm",
      ),
    );
    const agent = clientModule.createDeviceClient(origin, origin + "/realm");
    const key = await agent.pairOAuth(makeKey());
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(calls, 1);
    assert.equal(hub.diagnostics().enrolled, 1);
    assert.ok(hub.diagnostics().connected);
  } finally {
    globalThis.fetch = nativeFetch;
    await hub.close();
  }
});

test("folder binding verifies an ambiguous response without replaying the write", async (t) => {
  const { createDeviceClient } = await import(
    "../../out/extension/device-client.cjs"
  );
  const origin = "https://hub.example.test";
  const request = {
    projectId: "9142ea2d-c748-4187-84f1-92cc0befbc11",
    folderGrantId: "8a19ecda-68a0-477b-837f-a87b29c53bfe",
    mode: "execute" as const,
  };
  const bodies: unknown[] = [];
  let deny = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (deny)
        return Response.json({ error: "unauthorized" }, { status: 401 });
      if (body.action !== "verify")
        throw new DOMException("fixture response lost", "TimeoutError");
      return Response.json({ ok: true });
    },
  );
  const client = createDeviceClient(origin, origin + "/realm");
  await client.bindProjectFolder(
    "fixture",
    request.projectId,
    request.folderGrantId,
    request.mode,
  );
  assert.deepEqual(bodies, [request, { ...request, action: "verify" }]);
  bodies.length = 0;
  deny = true;
  await assert.rejects(
    client.bindProjectFolder(
      "fixture",
      request.projectId,
      request.folderGrantId,
      request.mode,
    ),
  );
  assert.deepEqual(bodies, [request]);
});

test("native OAuth infers discovery even without the release config flag", async () => {
  const nativeIssuer = "https://hub.invalid/oauth";
  const urls: string[] = [];
  const login = loginModule.createDeviceLogin({
    issuer: nativeIssuer,
    clientId,
    fetcher: async (target) => {
      assert.equal(typeof target, "string");
      const url = String(target);
      urls.push(url);
      if (url.endsWith("/.well-known/openid-configuration"))
        return response({
          issuer: nativeIssuer,
          device_authorization_endpoint: nativeIssuer + "/device/authorize",
          token_endpoint: nativeIssuer + "/token",
        });
      assert.equal(url, nativeIssuer + "/device/authorize");
      return response({
        ...deviceResponse,
        verification_uri: nativeIssuer + "/device",
      });
    },
  });
  assert.equal((await login.start()).verificationUrl, nativeIssuer + "/device");
  assert.deepEqual(urls, [
    nativeIssuer + "/.well-known/openid-configuration",
    nativeIssuer + "/device/authorize",
  ]);
});
