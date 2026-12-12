import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openBackgroundRunnerPreview } from "../../out/extension/background-runner-preview-store.cjs";

test("preview claims two samples in parallel, drains current ones, and isolates owners", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-preview-store-"));
  const db = await openBackgroundRunnerPreview(join(dir, "sample.sqlite"));
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await db.submit("a", "initial"), undefined);
  await db.setEnabled(true);
  const a = (await db.submit("a", "first"))!;
  const b = (await db.submit("a", "second"))!;
  const c = (await db.submit("a", "third"))!;
  assert.equal((await db.submit("a", "first"))?.id, a.id);
  assert.equal(await db.get("b", a.id), undefined);
  assert.deepEqual(await db.tick(), { accepting: true, active: 2 });
  assert.equal((await db.get("a", a.id))?.status, "running");
  assert.equal((await db.get("a", b.id))?.status, "running");
  assert.equal((await db.get("a", c.id))?.status, "queued");
  await db.setEnabled(false);
  assert.equal(await db.submit("a", "new"), undefined);
  for (let i = 0; i < 10; i++) await db.tick();
  assert.equal((await db.get("a", a.id))?.status, "complete");
  assert.equal((await db.get("a", b.id))?.status, "complete");
  assert.equal((await db.get("a", c.id))?.starts, 0);
  assert.deepEqual(await db.tick(), { accepting: false, active: 0 });
  await db.setEnabled(true);
  assert.deepEqual(await db.tick(), { accepting: true, active: 1 });
  await db.recover();
  assert.equal((await db.get("a", c.id))?.status, "interrupted");
  await db.tick();
  assert.equal((await db.get("a", c.id))?.starts, 1);
});
