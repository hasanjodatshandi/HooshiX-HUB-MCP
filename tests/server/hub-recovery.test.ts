import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { createTestPairAuth } from "./local-device-fixture.ts";

test("ری‌استارت هاب آماده‌بودن را جعل نمی‌کند؛ ثبت دوبارهٔ دو حساب مستقل است", async () => {
  const accountToken = () => randomBytes(32).toString("base64url");
  const accounts = { first: accountToken(), second: accountToken() };
  const auth = await createTestPairAuth();
  const makeHub = () =>
    createHub(accounts, { verifyPairToken: auth.verifyPairToken });
  const firstRun = makeHub();
  let hub = firstRun;
  let url = await hub.listen();
  async function post(path: string, token: string) {
    const response = await fetch(url + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
    return { status: response.status, body: await response.json() };
  }
  async function pair(account: keyof typeof accounts) {
    const response = await post("/pair/oauth", await auth.tokenFor(account));
    assert.equal(response.status, 200);
    return response.body.deviceToken;
  }
  async function state(account: keyof typeof accounts) {
    const response = await post("/status", accounts[account]);
    assert.equal(response.status, 200);
    return response.body.state;
  }
  let oldFirst, oldSecond;
  try {
    oldFirst = await pair("first");
    oldSecond = await pair("second");
    await post("/poll", oldFirst);
    await post("/poll", oldSecond);
    assert.deepEqual(
      [await state("first"), await state("second")],
      ["ready", "ready"],
    );
  } finally {
    await firstRun.close();
  }

  hub = makeHub();
  url = await hub.listen();
  try {
    assert.equal((await post("/poll", oldFirst)).status, 401);
    assert.equal((await post("/poll", oldSecond)).status, 401);
    assert.deepEqual(
      [await state("first"), await state("second")],
      ["offline", "offline"],
    );
    const first = await pair("first");
    await post("/poll", first);
    assert.deepEqual(
      [await state("first"), await state("second")],
      ["ready", "offline"],
    );
    const second = await pair("second");
    await post("/poll", second);
    await post("/disconnect", first);
    assert.deepEqual(
      [await state("first"), await state("second")],
      ["offline", "ready"],
    );
  } finally {
    await hub.close();
  }
});
