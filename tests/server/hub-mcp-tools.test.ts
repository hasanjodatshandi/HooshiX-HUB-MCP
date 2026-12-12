import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHub } from "../../out/server/hub.js";
import { openDeviceStore } from "../../out/server/device-store.js";
import { createTestPairAuth } from "./local-device-fixture.ts";

test("دو حساب جدا می‌مانند و اتصال پس از راه‌اندازی دوباره با heartbeat برمی‌گردد", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-typed-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accounts = {
    owner: randomBytes(32).toString("base64url"),
    second: randomBytes(32).toString("base64url"),
  };
  const auth = await createTestPairAuth();
  const deviceFile = join(dir, "devices.json");
  const originals = openDeviceStore(deviceFile, Object.keys(accounts), {
    initialize: true,
  });
  const first = createHub(accounts, {
    deviceStore: originals,
    freshStatusMs: 6500,
    verifyPairToken: auth.verifyPairToken,
    heartbeatTtl: 18000,
  });
  let origin = await first.listen();
  const post = async (path: string, bearer: string) =>
    fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + bearer },
    });
  const paired = await (
    await post("/pair/oauth", await auth.tokenFor("second"))
  ).json();
  assert.equal((await post("/poll", paired.deviceToken)).status, 200);
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "ready",
  );
  assert.equal(
    (await (await post("/status", accounts.owner)).json()).state,
    "offline",
  );
  await first.close();
  const second = createHub(accounts, {
    deviceStore: openDeviceStore(deviceFile, Object.keys(accounts)),
    freshStatusMs: 6500,
    heartbeatTtl: 18000,
  });
  t.after(async () => await second.close());
  origin = await second.listen();
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "offline",
  );
  assert.equal((await post("/poll", paired.deviceToken)).status, 200);
  assert.equal(
    (await (await post("/status", accounts.second)).json()).state,
    "ready",
  );
  assert.equal(
    (await (await post("/status", accounts.owner)).json()).state,
    "offline",
  );
  assert.equal((await post("/disconnect", paired.deviceToken)).status, 200);
  assert.equal((await post("/poll", paired.deviceToken)).status, 401);
});
