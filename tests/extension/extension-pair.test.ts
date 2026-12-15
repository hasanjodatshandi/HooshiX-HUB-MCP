import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";

test("فرمان‌های افزونهٔ کامپایل‌شده با ورود مرورگری وصل و جدا می‌شوند", async () => {
  const config = requireConfig();
  const { origin, issuer } = config;
  assert.equal(config.discoverEndpoints, true);
  let browserUrl: string | undefined;
  const oauthRequests: string[] = [];
  const credential = randomBytes(32).toString("base64url");
  const loginToken = randomBytes(32).toString("base64url");
  let verifiedLogins = 0;
  const hub = createHub(
    { fixture: credential },
    {
      verifyPairToken: async (token) => {
        assert.equal(token, loginToken);
        verifiedLogins++;
        return "fixture";
      },
    },
  );
  const url = await hub.listen();
  const nativeFetch = globalThis.fetch;
  const commands = new Map<string, () => Promise<void>>();
  const saved = new Map<string, string>();
  function runCommand(name: string) {
    const action = commands.get(name);
    assert.ok(action, "Expected a registered command: " + name);
    return action();
  }
  const secretListeners = new Set<(event: { key: string }) => void>();
  const context = {
    subscriptions: [],
    secrets: {
      onDidChange(listener: (event: { key: string }) => void) {
        secretListeners.add(listener);
        return {
          dispose() {
            secretListeners.delete(listener);
          },
        };
      },
      async get(key: string) {
        return saved.get(key);
      },
      async store(key: string, value: string) {
        saved.set(key, value);
        for (const listener of secretListeners) listener({ key });
      },
      async delete(key: string) {
        saved.delete(key);
        for (const listener of secretListeners) listener({ key });
      },
    },
  };
  type Sidebar = {
    getChildren(): Promise<{ label: string; command?: { command: string } }[]>;
  };
  let provider: Sidebar | undefined;
  let refreshes = 0,
    pollAttempts = 0;
  const pollDelays: number[] = [];
  let releaseThrottledRetry: (() => void) | undefined;
  const notices: string[] = [];
  const secretKey = "hooshix.hub.device.v2:" + new URL(origin).host;
  const sidebar = () => {
    assert.ok(provider, "Expected the sidebar provider to be registered");
    return provider;
  };
  const label = async () => (await sidebar().getChildren())[0]?.label;
  const waitForLabel = async (expected: string) => {
    for (let i = 0; i < 100 && (await label()) !== expected; i++)
      await sleep(40);
    assert.equal(await label(), expected);
  };
  const api = {
    EventEmitter: class {
      event() {}
      fire() {
        refreshes++;
      }
      dispose() {}
    },
    TreeItemCollapsibleState: { Collapsed: 1, Expanded: 2 },
    TreeItem: class {
      readonly label: string;
      constructor(label: string) {
        this.label = label;
      }
    },
    ThemeIcon: class {
      readonly id: string;
      constructor(id: string) {
        this.id = id;
      }
    },
    env: {
      async openExternal(uri: string) {
        browserUrl = uri;
        return true;
      },
    },
    Uri: {
      parse(value: string) {
        return value;
      },
    },
    workspace: { isTrusted: true },
    commands: {
      registerCommand(name: string, action: () => Promise<void>) {
        commands.set(name, action);
      },
    },
    window: {
      createOutputChannel() {
        return { appendLine() {}, show() {} };
      },
      createTreeView(
        _id: string,
        { treeDataProvider }: { treeDataProvider: Sidebar },
      ) {
        provider = treeDataProvider;
        return { onDidExpandElement: () => ({ dispose() {} }), dispose() {} };
      },
      async showInformationMessage(
        message: string,
        options?: { modal?: boolean },
        action?: string,
      ) {
        notices.push(message);
        if (!options?.modal) return;
        assert.equal(
          message,
          "Approve HooshiX sign-in only if the browser shows this code: TEST-CODE",
        );
        assert.equal(action, "Open sign-in page");
        return action;
      },
      showErrorMessage() {
        throw new Error("Unexpected pairing error");
      },
    },
  };
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const load = Module._load;
  function requireConfig(): {
    origin: string;
    issuer: string;
    discoverEndpoints?: boolean;
  } {
    return createRequire(import.meta.url)("../../out/connection-config.json");
  }
  let extension:
    | { activate(fixture: typeof context): Promise<void>; deactivate(): void }
    | undefined;
  const status = async () =>
    fetch(url + "/status", {
      method: "POST",
      headers: { authorization: "Bearer " + credential },
    }).then((r) => r.json());
  try {
    globalThis.fetch = async (target, options) => {
      if (typeof target === "string" && target.startsWith(issuer + "/")) {
        oauthRequests.push(target);
        if (target === issuer + "/.well-known/openid-configuration")
          return Response.json({
            issuer,
            device_authorization_endpoint: issuer + "/device/authorize",
            token_endpoint: issuer + "/token",
          });
        assert.ok(options?.body instanceof URLSearchParams);
        assert.equal(options.body.get("client_id"), "hooshix-device");
        if (target === issuer + "/device/authorize") {
          assert.equal(options.body.get("scope"), "device:pair");
          return Response.json({
            device_code: "fixture-code",
            user_code: "TEST-CODE",
            verification_uri_complete: issuer + "/device?user_code=TEST-CODE",
            interval: 1,
            expires_in: 60,
          });
        }
        assert.equal(target, issuer + "/token");
        assert.equal(options.body.get("device_code"), "fixture-code");
        return Response.json({
          access_token: loginToken,
          token_type: "Bearer",
        });
      }
      if (typeof target === "string" && target.startsWith(origin + "/")) {
        assert.notEqual(new URL(target).pathname, "/pair");
        if (target === origin + "/poll") {
          pollAttempts++;
          if (pollAttempts === 1 || pollAttempts === 4)
            throw new TypeError("fixture temporary interruption");
          if (pollAttempts === 2)
            return new Response(null, {
              status: 429,
              headers: { "Retry-After": "110" },
            });
        }
        return nativeFetch(url + target.slice(origin.length), options);
      }
      return nativeFetch(target, options);
    };
    try {
      Module._load = function (id: string, ...args: unknown[]) {
        if (id === "vscode") return api;
        if (id === "node:timers")
          return {
            clearTimeout,
            setTimeout(callback: () => void, ms: number) {
              pollDelays.push(ms);
              if (pollAttempts === 1 || (ms >= 110_000 && ms <= 115_000)) {
                const timer = setTimeout(callback, 10_000);
                timer.unref();
                if (pollAttempts === 2)
                  releaseThrottledRetry = () => {
                    clearTimeout(timer);
                    callback();
                  };
                return timer;
              }
              return setTimeout(callback, 80);
            },
          };
        return load.call(this, id, ...args);
      };
      extension = require("../../out/extension.cjs");
    } finally {
      Module._load = load;
    }
    assert.ok(extension);
    await extension.activate(context);
    assert.equal(await label(), "Status: Disconnected");
    assert.deepEqual(
      (await sidebar().getChildren())
        .slice(1, 3)
        .map((item) => item.command?.command),
      ["hooshixHub.connect", "hooshixHub.disconnect"],
    );
    assert.deepEqual(
      (await sidebar().getChildren()).slice(3).map((item) => item.label),
      ["Projects", "Project Memories", "Runner Jobs", "Background Jobs"],
    );
    assert.deepEqual(await status(), { state: "offline" });
    await runCommand("hooshixHub.connect");
    assert.deepEqual(oauthRequests, [
      issuer + "/.well-known/openid-configuration",
      issuer + "/device/authorize",
      issuer + "/token",
    ]);
    assert.equal(browserUrl, issuer + "/device?user_code=TEST-CODE");
    assert.equal(verifiedLogins, 1);
    const savedKey = saved.get(secretKey);
    assert.ok(savedKey);
    assert.match(savedKey, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(saved.get(secretKey), loginToken);
    await waitForLabel("Status: Connection interrupted. Retrying…");
    assert.equal(pollAttempts, 1);
    await runCommand("hooshixHub.connect");
    assert.equal(pollAttempts, 2);
    assert.ok(notices.includes("Retrying the HooshiX connection now."));
    for (let i = 0; i < 50 && !releaseThrottledRetry; i++) await sleep(20);
    assert.ok(releaseThrottledRetry);
    await runCommand("hooshixHub.connect");
    assert.equal(pollAttempts, 2);
    assert.equal(verifiedLogins, 1);
    releaseThrottledRetry();
    await waitForLabel("Status: Connected");
    assert.ok(refreshes >= 4);
    for (let i = 0; i < 50 && pollDelays.length < 5; i++) await sleep(20);
    const [first, throttled, normal, grace, reset] = pollDelays;
    assert.ok(
      first !== undefined &&
        throttled !== undefined &&
        normal !== undefined &&
        grace !== undefined &&
        reset !== undefined,
    );
    assert.ok(first >= 2_000 && first <= 3_000);
    assert.ok(throttled >= 110_000 && throttled <= 115_000);
    assert.ok(normal >= 27_000 && normal <= 33_000);
    assert.ok(grace > 0 && grace <= 50_000);
    assert.ok(reset >= 2_000 && reset <= 3_000);
    assert.equal(await label(), "Status: Connected");
    extension.deactivate();
    assert.ok(saved.has(secretKey));
    await extension.activate(context);
    await waitForLabel("Status: Connected");
    assert.equal(verifiedLogins, 1);
    let reply;
    for (let i = 0; i < 10; i++) {
      reply = await status();
      if (reply.state === "ready") break;
      await sleep(30);
    }
    assert.deepEqual(reply, { state: "ready" });
    await runCommand("hooshixHub.disconnect");
    assert.equal(await label(), "Status: Disconnected");
    assert.equal(saved.has(secretKey), false);
    assert.ok(notices.includes("Disconnected from HooshiX."));
    assert.deepEqual(await status(), { state: "offline" });
    saved.set(secretKey, randomBytes(32).toString("base64url"));
    extension.deactivate();
    await extension.activate(context);
    await waitForLabel("Status: Disconnected");
    assert.equal(saved.has(secretKey), false);
    assert.equal(verifiedLogins, 1);
  } finally {
    try {
      await extension?.deactivate();
    } finally {
      globalThis.fetch = nativeFetch;
      await hub.close();
    }
  }
});
