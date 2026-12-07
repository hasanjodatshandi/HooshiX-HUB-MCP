import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  accountAccess,
  readAllowedAccounts,
} from "../../out/server/account-access.js";
import { createHub } from "../../out/server/hub.js";
import { openDeviceStore } from "../../out/server/device-store.js";

test("تغییر حساب‌های مجاز بدون ری‌استارت هاب اعمال می‌شود", async () => {
  const temp = await mkdtemp(join(tmpdir(), "hooshix-account-test-"));
  const file = join(temp, "subjects");
  const a = "00000000-0000-0000-0000-000000000001";
  const b = "00000000-0000-0000-0000-000000000002";
  const c = "00000000-0000-0000-0000-000000000003";
  const update = async (value: string) => {
    await writeFile(file + ".next", value, { mode: 0o600, flag: "wx" });
    await rename(file + ".next", file);
  };
  await update(a);
  const isAccountActive = accountAccess(file);
  const deviceStore = openDeviceStore(join(temp, "devices"), [a], {
    initialize: true,
    isAccountActive,
  });
  const hub = createHub(
    {},
    { deviceStore, isAccountActive, verifyPairToken: async (token) => token },
  );
  const url = await hub.listen();
  const post = (path: string, token: string) =>
    fetch(url + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
  try {
    assert.equal((await post("/pair/oauth", c)).status, 401);
    await update([a, b, c].join("\n"));
    assert.deepEqual([...readAllowedAccounts(file)], [a, b, c]);
    const response = await post("/pair/oauth", c);
    assert.equal(response.status, 200);
    const { deviceToken } = await response.json();
    assert.equal((await post("/poll", deviceToken)).status, 200);
    const statusCredential = hub.statusCredential(c);
    assert.ok(statusCredential);
    assert.equal((await post("/status", statusCredential)).status, 200);
    await update([a, b].join("\n"));
    assert.equal((await post("/poll", deviceToken)).status, 401);
    assert.equal((await post("/status", statusCredential)).status, 401);
    assert.equal((await post("/pair/oauth", c)).status, 401);
    await update(a + "\n" + a);
    assert.equal(isAccountActive(a), false);
    await update("");
    assert.equal(isAccountActive(a), false);
  } finally {
    await hub.close();
    await rm(temp, { recursive: true, force: true });
  }
});
