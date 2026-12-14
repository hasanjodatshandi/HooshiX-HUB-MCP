import { randomBytes } from "node:crypto";
import { createHub } from "../../out/server/hub.js";
import { openNativeAccountPolicy } from "../../out/native-auth/infrastructure/account-policy.js";
import { createPairTokenVerifier } from "../../out/server/pair-token.js";
import { openDeviceStore } from "../../out/server/device-store.js";
import type { EmailActionMessage } from "../../out/native-auth/domain/email-actions.js";
import { selfSignupFixture } from "./native-self-signup.ts";
import assert from "node:assert/strict";
import test from "node:test";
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
import type { IdentityConfig } from "../../out/native-auth/config.js";

function field(html: string, name: string) {
  const element = [...html.matchAll(/<input\b[^>]+>/gi)]
    .map((m) => m[0])
    .find((s) => s.includes('name="' + name + '"'));
  return element?.match(/\bvalue="([^"]*)"/)?.[1];
}
test("self-registered account automatically gets a VS Code pairing token and can register its device", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-native-device-"));
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = "http://127.0.0.1:" + port;
  const prefix = "/oauth";
  const cfg: IdentityConfig = {
    origin,
    prefix,
    issuer: origin + prefix,
    port,
    secure: false,
    dataDir: dir,
    allowRegistration: true,
    chatGptRedirects: [],
    approvalRedirects: [],
  };
  const store = await NativeAuthStore.open(dir);
  generateIdentityKeys(dir);
  const messages: EmailActionMessage[] = [];
  const deviceStatePath = join(dir, "devices.json");
  const deviceStore = openDeviceStore(deviceStatePath, [], {
    initialize: true,
    isAccountActive: () => true,
  });
  const { app } = createNativeIdentity(cfg, store, readIdentityKeys(dir), {
    deviceStatePath,
    emailSender: async (message) => {
      messages.push(message);
    },
  });
  server.on("request", app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const password = "example-fixture-password-42";
  const cookies = new Map<string, string>();
  async function call(path: string, form?: Record<string, string>) {
    const u = new URL(path, origin);
    assert.equal(u.origin, origin, "test requests never leave loopback");
    const headers = new Headers();
    if (cookies.size)
      headers.set(
        "cookie",
        [...cookies].map(([k, v]) => k + "=" + v).join("; "),
      );
    if (form) headers.set("origin", origin);
    const r = await fetch(u, {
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
    "self-device@example.invalid",
    password,
  );
  const startDevice = await call(prefix + "/device/authorize", {
    client_id: "hooshix-device",
    scope: "device:pair",
  });
  assert.equal(startDevice.status, 200);
  const device = (await startDevice.json()) as {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
  };
  assert.ok(
    device.device_code && device.user_code && device.verification_uri_complete,
  );
  const inputPage = await call(prefix + "/device");
  assert.match(await inputPage.text(), /<button[^>]+form="op.deviceInputForm"/);
  let confirmedVisibleForm = false;
  let v = await call(device.verification_uri_complete);
  const direct = await v.clone().text();
  assert.ok(direct.includes('<code dir="ltr">' + device.user_code + "</code>"));
  assert.doesNotMatch(direct, /document\.forms\[0\]\.submit/);
  const tabProof = field(direct, "device_tab");
  assert.ok(tabProof);
  const differentBrowser = await fetch(origin + prefix + "/device", {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams({
      user_code: device.user_code,
      device_tab: tabProof,
      confirm: "yes",
    }),
  });
  assert.equal(differentBrowser.status, 403);
  // The other tab rotates the provider's shared CSRF state.
  assert.equal((await call(prefix + "/device")).status, 200);
  for (let i = 0; i < 18; i++) {
    const location = v.headers.get("location");
    if (location) {
      v = await call(location);
      continue;
    }
    const doc = await v.text();
    assert.equal(
      v.status,
      200,
      "device browser flow at " +
        new URL(v.url).pathname +
        " " +
        doc.slice(0, 120),
    );
    if (doc.includes('name="password"')) {
      v = await call(v.url, { email: user.email, password });
      continue;
    }
    if (doc.includes('name="choice"')) {
      v = await call(v.url, { choice: "allow" });
      continue;
    }
    const xsrf = field(doc, "xsrf");
    if (xsrf) {
      const confirm = /name=["']confirm["']/.test(doc);
      if (confirm) {
        assert.match(doc, /<button[^>]+form="op.deviceConfirmForm"/);
        assert.match(doc, /name="abort"/);
        assert.ok(
          doc.includes('<code dir="ltr">' + device.user_code + "</code>"),
        );
        confirmedVisibleForm = true;
      }
      v = await call(prefix + "/device", {
        xsrf,
        user_code: device.user_code,
        ...(confirm
          ? {
              confirm: "yes",
              ...(field(doc, "device_tab")
                ? { device_tab: field(doc, "device_tab")! }
                : {}),
            }
          : {}),
      });
      continue;
    }
    break;
  }
  assert.ok(confirmedVisibleForm);
  const pairRes = await call(prefix + "/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: "hooshix-device",
    device_code: device.device_code,
  });
  const pair = (await pairRes.json()) as {
    access_token: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  assert.equal(
    pairRes.status,
    200,
    "device code accepted: " +
      (pair.error ?? "") +
      " " +
      (pair.error_description ?? ""),
  );
  assert.equal(pair.refresh_token, undefined);
  const jwks = createLocalJWKSet(await (await call(prefix + "/jwks")).json());
  const verified = await jwtVerify(pair.access_token, jwks, {
    issuer: cfg.issuer,
    audience: origin + "/pair/oauth",
    typ: "at+jwt",
    algorithms: ["ES256"],
  });
  assert.equal(verified.payload.azp, "hooshix-device");
  assert.equal(verified.payload.scope, "device:pair");
  assert.equal(verified.payload.session_generation, 0);
  assert.ok(verified.payload.jti);
  await assert.rejects(
    jwtVerify(pair.access_token, jwks, {
      issuer: cfg.issuer,
      audience: origin + "/mcp",
    }),
  );
  const policy = openNativeAccountPolicy(dir);
  const hub = createHub(
    {},
    {
      isAccountActive: policy.active,
      sessionGeneration: policy.sessionGeneration,
      deviceStore,
      backgroundRunnerDb: join(dir, "runner.sqlite"),
      enableTerminal: true,
      verifyPairToken: createPairTokenVerifier({
        issuer: cfg.issuer,
        audience: origin + "/pair/oauth",
        clientId: "hooshix-device",
        resolveKey: jwks,
        isTokenCurrent: policy.isTokenCurrent,
      }),
    },
  );
  const hubUrl = await hub.listen();
  try {
    const key = randomBytes(32).toString("base64url");
    const connected = await fetch(hubUrl + "/pair/oauth", {
      method: "POST",
      headers: {
        authorization: "Bearer " + pair.access_token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceKey: key,
        deviceName: "self-service-device",
      }),
    });
    assert.equal(connected.status, 200);
    const heartbeat = await fetch(hubUrl + "/poll", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(heartbeat.status, 200);
    assert.deepEqual(
      hub.listDevices(user.id).map((dev) => [dev.name, dev.state]),
      [["self-service-device", "ready"]],
    );
    assert.deepEqual(hub.listDevices("another-user"), []);
    assert.equal(
      (await call(prefix + "/console/login", { email: user.email, password }))
        .status,
      303,
    );
    assert.equal((await call(prefix + "/console/logout", {})).status, 303);
    const freshDevice = await call(prefix + "/device/authorize", {
      client_id: "hooshix-device",
      scope: "device:pair",
    });
    assert.equal(freshDevice.status, 200);
    const { verification_uri_complete: freshUrl, user_code: freshCode } =
      (await freshDevice.json()) as {
        verification_uri_complete: string;
        user_code: string;
      };
    const freshPage = await call(freshUrl);
    const freshProof = field(await freshPage.text(), "device_tab");
    assert.ok(freshProof);
    let next = await call(prefix + "/device", {
      user_code: freshCode,
      device_tab: freshProof,
      confirm: "yes",
    });
    for (let i = 0; i < 10 && next.headers.get("location"); i++) {
      next = await call(next.headers.get("location")!);
    }
    assert.match(await next.text(), /name="password"/);
    const stillConnected = await fetch(hubUrl + "/poll", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(stillConnected.status, 200);

    const runner = await fetch(hubUrl + "/runner/enroll", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(runner.status, 200);
    const { token: runnerToken } = (await runner.json()) as { token: string };
    const runnerPoll = () =>
      fetch(hubUrl + "/runner/poll", {
        method: "POST",
        headers: { authorization: "Bearer " + runnerToken },
      });
    assert.equal((await runnerPoll()).status, 200);
    assert.equal(
      (await call(prefix + "/console/login", { email: user.email, password }))
        .status,
      303,
    );
    assert.match(
      await (await call(prefix + "/console")).text(),
      /self-service-device/,
    );
    assert.equal((await call(prefix + "/console/revoke", {})).status, 303);
    assert.deepEqual(hub.listDevices(user.id), []);
    assert.equal(
      (
        await fetch(hubUrl + "/poll", {
          method: "POST",
          headers: { authorization: "Bearer " + key },
        })
      ).status,
      401,
    );
    assert.equal((await runnerPoll()).status, 401);
    assert.equal(
      (await call(prefix + "/console/login", { email: user.email, password }))
        .status,
      303,
    );
    assert.doesNotMatch(
      await (await call(prefix + "/console")).text(),
      /self-service-device/,
    );

    assert.deepEqual(
      policy.filter(user.id, ["mcp:status:read", "mcp:terminal:shell"]),
      ["mcp:status:read"],
    );
  } finally {
    await hub.close();
    policy.close();
  }
});
