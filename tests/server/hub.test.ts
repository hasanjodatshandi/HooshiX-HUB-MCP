import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import {
  createLocalDeviceFixture,
  createTestPairAuth,
} from "./local-device-fixture.ts";

test("هاب فقط به دستگاه حساب مجاز درخواست وضعیت می‌دهد", async (t) => {
  const randomToken = () => randomBytes(32).toString("base64url");
  const hasan = randomToken(),
    parsa = randomToken();
  let time = Date.now();
  const auth = await createTestPairAuth();
  const hub = createHub(
    { hasan, parsa },
    { now: () => time, verifyPairToken: auth.verifyPairToken },
  );
  const origin = await hub.listen();
  t.after(async () => await hub.close());
  const client = createLocalDeviceFixture(origin);
  async function post(path: string, token: string) {
    const r = await fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
    return { status: r.status, body: await r.json() };
  }
  await t.test("توکن نامعتبر و دستگاه ثبت‌نشده", async () => {
    assert.equal((await post("/status", randomToken())).status, 401);
    assert.deepEqual((await post("/status", hasan)).body, { state: "offline" });
  });
  const code = await auth.tokenFor("hasan");
  const hd = await client.pair(code);
  const pd = await client.pair(await auth.tokenFor("parsa"));
  await t.test(
    "توکن جفت‌سازی فقط یک بار کار می‌کند و دو نوع اعتبار جدا هستند",
    async () => {
      assert.equal((await post("/pair/oauth", code)).status, 401);
      assert.equal((await post("/status", hd)).status, 401);
      assert.equal((await post("/poll", hasan)).status, 401);
    },
  );
  await t.test(
    "وضعیت هر حساب به پیام تازهٔ دستگاه خودش وابسته است",
    async () => {
      await client.poll(hd);
      assert.deepEqual((await post("/status", hasan)).body, { state: "ready" });
      assert.deepEqual((await post("/status", parsa)).body, {
        state: "offline",
      });
      await client.poll(pd);
      await client.disconnect(hd);
      assert.deepEqual((await post("/status", hasan)).body, {
        state: "offline",
      });
      assert.deepEqual((await post("/status", parsa)).body, { state: "ready" });
    },
  );
  await t.test(
    "جفت‌سازی تازه قبلی را لغو می‌کند؛ توکن منقضی رد می‌شود",
    async () => {
      const replacement = await client.pair(await auth.tokenFor("parsa"));
      assert.equal((await post("/poll", pd)).status, 401);
      await client.poll(replacement);
      const expired = await auth.tokenFor("hasan", "-1m");
      time += 60_001;
      assert.equal((await post("/pair/oauth", expired)).status, 401);
      assert.deepEqual((await post("/status", parsa)).body, {
        state: "offline",
      });
      assert.equal((await post("/shell", replacement)).status, 404);
    },
  );
});

test("هاب فقط پیام تأییدشدهٔ تازه را ready می‌شمارد و قطع عمدی فوری است", async () => {
  const credential = randomBytes(32).toString("base64url");
  let time = 0;
  const auth = await createTestPairAuth();
  const hub = createHub(
    { member: credential },
    {
      now: () => time,
      heartbeatTtl: 18000,
      freshStatusMs: 6500,
      verifyPairToken: auth.verifyPairToken,
    },
  );
  const origin = await hub.listen();
  try {
    const client = createLocalDeviceFixture(origin);
    const device = await client.pair(await auth.tokenFor("member"));
    async function read() {
      const r = await fetch(origin + "/status", {
        method: "POST",
        headers: { authorization: "Bearer " + credential },
      });
      return (await r.json()).state;
    }
    assert.equal(await read(), "offline");
    await client.poll(device);
    assert.equal(await read(), "ready");
    time = 6501;
    assert.equal(await read(), "unreachable");
    time = 18001;
    assert.equal(await read(), "offline");
    await client.poll(device);
    assert.equal(await read(), "ready");
    await client.disconnect(device);
    assert.equal(await read(), "offline");
    assert.equal(hub.diagnostics().heartbeatReady, 2);
    assert.equal(hub.diagnostics().staleHeartbeats, 1);
  } finally {
    await hub.close();
  }
});
