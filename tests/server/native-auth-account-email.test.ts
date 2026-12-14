import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeIdentity } from "../../out/native-auth/server.js";
import { NativeAuthStore } from "../../out/native-auth/infrastructure/sqlite-store.js";
import {
  generateIdentityKeys,
  readIdentityKeys,
} from "../../out/native-auth/infrastructure/keys.js";
import { resendSender } from "../../out/native-auth/infrastructure/email-sender.js";
import { openDeviceStore, digest } from "../../out/server/device-store.js";
import type { EmailActionMessage } from "../../out/native-auth/domain/email-actions.js";

test("verified registration, private device dashboard, mail recovery, and password change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-account-flows-"));
  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const origin = "http://127.0.0.1:" + port,
    prefix = "/oauth",
    consolePath = prefix + "/console";
  const store = await NativeAuthStore.open(dir);
  generateIdentityKeys(dir);
  const messages: EmailActionMessage[] = [];
  const devices = join(dir, "devices.json");
  const { app } = createNativeIdentity(
    {
      origin,
      prefix,
      issuer: origin + prefix,
      port,
      secure: false,
      dataDir: dir,
      allowRegistration: true,
      chatGptRedirects: [],
      approvalRedirects: [],
    },
    store,
    readIdentityKeys(dir),
    {
      emailSender: async (message) => {
        messages.push(message);
      },
      deviceStatePath: devices,
    },
  );
  server.on("request", app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const aEmail = "owner@hooshix.invalid",
    bEmail = "other@hooshix.invalid";
  const old = "old-fixture-password-42",
    next = "new-fixture-password-89",
    last = "final-fixture-password-92";
  const other = await store.addAccount(bEmail, "Another owner", old);
  assert.equal(await store.emailVerified(other.id), false);
  const deviceStore = openDeviceStore(devices, [], {
    initialize: true,
    isAccountActive: () => true,
  });
  deviceStore.set(
    other.id,
    digest("other secret device fingerprint"),
    "Other-private-workstation",
  );
  const browser = () => {
    const jar = new Map<string, string>();
    return async (
      where: string,
      fields?: Record<string, string>,
      from = origin,
    ) => {
      const url = new URL(where, origin);
      assert.equal(url.origin, origin);
      const headers = new Headers();
      if (jar.size)
        headers.set(
          "Cookie",
          [...jar].map(([key, v]) => key + "=" + v).join("; "),
        );
      if (fields) headers.set("Origin", from);
      const r = await fetch(url, {
        headers,
        redirect: "manual",
        ...(fields
          ? { method: "POST", body: new URLSearchParams(fields) }
          : {}),
      });
      for (const value of r.headers.getSetCookie()) {
        const first = value.split(";")[0]!,
          i = first.indexOf("=");
        const key = first.slice(0, i),
          text = first.slice(i + 1);
        if (!text || /Max-Age=0/i.test(value)) jar.delete(key);
        else jar.set(key, text);
      }
      return r;
    };
  };
  const b = browser();
  const baseLogin = consolePath + "/login",
    forgot = consolePath + "/forgot-password";
  const waitMessage = async (count: number) => {
    for (let i = 0; i < 80 && messages.length < count; i++)
      await new Promise((ok) => setTimeout(ok, 15));
    assert.equal(messages.length, count);
    return messages[count - 1]!;
  };
  assert.match(await (await b(baseLogin)).text(), /forgot-password/);
  const signupForm = await (await b(consolePath + "/register")).text();
  assert.match(signupForm, /name="email"/);
  assert.doesNotMatch(signupForm, /name="password"/);
  assert.equal(
    (
      await b(consolePath + "/register", {
        email: aEmail,
        name: "ثبت‌نام آزمایشی",
      })
    ).status,
    200,
  );
  const invitation = await waitMessage(1);
  assert.equal(invitation.to, aEmail);
  assert.equal(invitation.kind, "signup");
  assert.equal(
    (await b(baseLogin, { email: aEmail, password: old })).status,
    401,
  );
  assert.ok(!(await store.listAccounts()).some((x) => x.email === aEmail));
  const token = new URL(invitation.link).searchParams.get("ticket")!;
  const stored = await store.db
    .selectFrom("email_actions")
    .select("hash")
    .executeTakeFirstOrThrow();
  assert.equal(stored.hash, createHash("sha256").update(token).digest("hex"));
  assert.notEqual(stored.hash, token);

  const firstGet = await b(invitation.link);
  assert.equal(firstGet.status, 303);
  assert.equal(
    firstGet.headers.get("location"),
    consolePath + "/complete-registration",
  );
  assert.equal(firstGet.headers.get("referrer-policy"), "no-referrer");
  assert.match(
    await (await b(consolePath + "/complete-registration")).text(),
    /name="confirmation"/,
  );
  assert.equal(
    (
      await b(
        consolePath + "/complete-registration",
        { password: old, confirmation: old },
        "https://other.invalid",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await b(consolePath + "/complete-registration", {
        password: old,
        confirmation: old,
      })
    ).status,
    303,
  );
  const owner = (await store.listAccounts()).find((x) => x.email === aEmail)!;
  assert.equal(await store.emailVerified(owner.id), true);
  assert.deepEqual(owner.permissions, ["mcp:status:read", "device:pair"]);
  await b(invitation.link);
  assert.equal(
    (
      await b(consolePath + "/complete-registration", {
        password: old,
        confirmation: old,
      })
    ).status,
    400,
  );
  for (const name of ["Quantum", "Laptop", "Office-PC"])
    deviceStore.set(owner.id, digest(randomBytes(8).toString("hex")), name);
  assert.equal(
    (await b(baseLogin, { email: aEmail, password: old })).status,
    303,
  );
  const dash = await (await b(consolePath)).text();
  for (const name of ["Quantum", "Laptop", "Office-PC"])
    assert.match(dash, new RegExp(name));
  assert.doesNotMatch(dash, /Other-private-workstation/);
  assert.match(dash, /change-password/);
  const stranger = browser();
  assert.equal(
    (await stranger(consolePath)).headers.get("location"),
    baseLogin,
  );

  const unknown = await b(forgot, { email: "unknown@hooshix.invalid" });
  const unverified = await b(forgot, { email: bEmail });
  const verified = await b(forgot, { email: aEmail });
  assert.equal(await unknown.text(), await unverified.text());
  const forgotText = await verified.text();
  assert.match(forgotText, /ایمیل تأییدشده/);
  const recovery = await waitMessage(2);
  assert.equal(recovery.to, aEmail);
  assert.equal(recovery.kind, "reset");
  const expiryTicket = await store.issueEmailAction("reset", aEmail, "");
  assert.ok(expiryTicket);
  await store.db
    .updateTable("email_actions")
    .set({ expires: 1 })
    .where("hash", "=", createHash("sha256").update(expiryTicket).digest("hex"))
    .execute();
  assert.equal(
    await store.completeEmailAction("reset", expiryTicket, next),
    false,
  );

  const tmpGrant = "test-grant";
  for (const [model, id, grant_id] of [
    ["Grant", tmpGrant, null],
    ["RefreshToken", "test-refresh", tmpGrant],
  ] as const) {
    await store.db
      .insertInto("oauth")
      .values({
        model,
        id,
        grant_id,
        account_id: owner.id,
        payload: "{}",
        expires: null,
        consumed: null,
        uid: null,
        user_code: null,
      })
      .execute();
  }
  const recovering = browser();
  assert.equal((await recovering(recovery.link)).status, 303);
  assert.equal(
    (
      await recovering(consolePath + "/reset-password", {
        password: next,
        confirmation: next,
      })
    ).status,
    303,
  );
  assert.deepEqual(
    await store.db
      .selectFrom("oauth")
      .select("id")
      .where("account_id", "=", owner.id)
      .execute(),
    [],
  );
  assert.equal((await b(consolePath)).headers.get("location"), baseLogin);
  assert.equal(
    (await b(baseLogin, { email: aEmail, password: old })).status,
    401,
  );
  assert.equal(
    (await b(baseLogin, { email: aEmail, password: next })).status,
    303,
  );
  await recovering(recovery.link);
  assert.equal(
    (
      await recovering(consolePath + "/reset-password", {
        password: last,
        confirmation: last,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await b(consolePath + "/change-password", {
        current: old,
        password: last,
        confirmation: last,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await b(consolePath + "/change-password", {
        current: next,
        password: last,
        confirmation: last,
      })
    ).status,
    303,
  );
  assert.equal((await b(consolePath)).headers.get("location"), baseLogin);
  assert.equal(
    (await b(baseLogin, { email: aEmail, password: last })).status,
    303,
  );
});

test("production mail adapter uses the named sender and a fixed encrypted API without exposing provider responses", async () => {
  assert.equal(resendSender({}), undefined);
  assert.throws(() =>
    resendSender({ HOOSHIX_NATIVE_EMAIL_FROM: "accounts@hooshix.com" }),
  );
  const out: { input: string; init?: RequestInit }[] = [];
  const request: typeof fetch = async (input, init) => {
    out.push({ input: String(input), ...(init ? { init } : {}) });
    return new Response("mock", { status: 200 });
  };
  const adapter = resendSender(
    {
      HOOSHIX_NATIVE_EMAIL_FROM: "accounts@hooshix.com",
      HOOSHIX_NATIVE_EMAIL_RESEND_API_KEY: "fake-key",
    },
    request,
  )!;
  await adapter({
    to: "test@hooshix.invalid",
    kind: "reset",
    link: "https://hub.hooshix.com/mock",
  });
  assert.equal(out[0]?.input, "https://api.resend.com/emails");
  const body = JSON.parse(String(out[0]?.init?.body));
  assert.equal(body.from, "accounts@hooshix.com");
  assert.equal(body.to[0], "test@hooshix.invalid");
  assert.equal(out[0]?.init?.redirect, "error");
});
