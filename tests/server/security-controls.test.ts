import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRateLimiter } from "../../out/server/rate-limit.js";
import express from "express";
import { attachIdentityAdmission } from "../../out/server/identity-admission.js";
import { withRevokedAccounts } from "../../out/server/account-access.js";

test("rate limits are isolated, bounded, and reset", () => {
  const limit = createRateLimiter(2, 1000, 2);
  assert.equal(limit("a", 0), 0);
  assert.equal(limit("b", 10), 0);
  assert.equal(limit("a", 20), 0);
  assert.equal(limit("a", 30), 1);
  assert.equal(limit("b", 40), 0);
  assert.equal(limit("c", 50), 1);
  assert.equal(limit("c", 1000), 0);
});
test("revocations affect existing credentials without authorizing unknown accounts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hooshix-revoked-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "revoked");
  const account = "00000000-0000-0000-0000-000000000001";
  await writeFile(file, "", { mode: 0o600 });
  let now = 100;
  const active = withRevokedAccounts(
    (id) => id === account,
    file,
    () => now,
  );
  assert.equal(active(account), true);
  await writeFile(file, account + "\n");
  now += 1000;
  assert.equal(active(account), false);
  assert.equal(active("not-a-user"), false);
  await writeFile(file, "invalid");
  now += 1000;
  assert.equal(active(account), false);
});

test("identity admissions return 429 with Retry-After without blocking a different route", async () => {
  const app = express();
  attachIdentityAdmission(app);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const prefix =
      "http://127.0.0.1:" + address.port + "/internal/identity-admission/";
    for (let i = 0; i < 12; i++)
      assert.equal((await fetch(prefix + "registration")).status, 204);
    const denied = await fetch(prefix + "registration");
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get("retry-after")) > 0);
    await denied.arrayBuffer();
    assert.equal((await fetch(prefix + "token")).status, 204);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
