import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("runner results remain owner- and device-scoped and survive reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "hooshix-ledger-"));
  const file = join(root, "runner.sqlite");
  let store = await openRunnerLedger(file);
  try {
    const a = (await store.issue("alice", "pc-a"))!;
    const b = (await store.issue("bob", "pc-b"))!;
    assert.equal(await store.issue("bob", "pc-a"), undefined);
    assert.equal(
      await store.submit("bob", "pc-a", "request", "validate_sample_data"),
      undefined,
    );
    assert.equal(
      await store.submit("alice", "pc-a", "request", "shell"),
      undefined,
    );
    const job = (await store.submit(
      "alice",
      "pc-a",
      "request",
      "validate_sample_data",
    ))!;
    assert.deepEqual(
      await store.submit("alice", "pc-a", "request", "validate_sample_data"),
      job,
    );
    assert.equal(await store.result("bob", job.id), undefined);
    assert.deepEqual(await store.poll(b), []);
    assert.deepEqual(await store.poll(a), [
      { id: job.id, status: "queued", operation: "validate_sample_data" },
    ]);
    const running = {
      status: "running",
      seq: 1,
      percent: 10,
      output: "started",
    } as const;
    assert.equal(await store.report(b, job.id, running), false);
    assert.equal(await store.report(a, job.id, running), true);
    assert.equal(await store.report(a, job.id, running), true);
    await store.close();
    store = await openRunnerLedger(file);
    assert.equal((await store.poll(a))?.[0]?.status, "running");
    assert.equal(
      await store.report(a, job.id, { ...running, seq: 2, percent: 5 }),
      false,
    );
    assert.equal(
      await store.report(a, job.id, {
        status: "complete",
        seq: 2,
        percent: 100,
        output: "verified",
      }),
      true,
    );
    assert.equal(
      await store.report(a, job.id, {
        status: "failed",
        seq: 3,
        percent: 100,
        output: "bad",
      }),
      false,
    );
    assert.equal((await store.result("alice", job.id))?.output, "verified");
    assert.deepEqual(await store.poll(a), []);
    const a2 = (await store.issue("alice", "pc-a"))!;
    assert.equal(await store.poll(a), undefined);
    assert.deepEqual(await store.poll(a2), []);
    assert.equal(await store.revoke("alice", "pc-a"), true);
    assert.equal(await store.poll(a2), undefined);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
