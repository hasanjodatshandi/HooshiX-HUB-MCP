import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("runner results remain owner- and device-scoped and survive reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "hooshix-ledger-"));
  const file = join(root, "runner.sqlite");
  const input = {
    projectId: "321fbdcd-be51-4417-a293-9d8e6e5bb6da",
    folderGrantId: "5ade2969-f972-473d-a1fa-1fbd79c7a61e",
  };
  let store = await openRunnerLedger(file, undefined, () => true);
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
      "node_build_test_v1",
      input,
    ))!;
    assert.deepEqual(
      await store.submit(
        "alice",
        "pc-a",
        "request",
        "node_build_test_v1",
        input,
      ),
      job,
    );
    assert.equal(await store.result("bob", job.id), undefined);
    assert.deepEqual(await store.poll(b), []);
    assert.deepEqual(await store.poll(a, true), [
      { id: job.id, status: "queued", operation: "node_build_test_v1", input },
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
    store = await openRunnerLedger(file, undefined, () => true);
    assert.equal((await store.poll(a, true))?.[0]?.status, "running");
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
    assert.deepEqual(await store.poll(a, true), []);
    const a2 = (await store.issue("alice", "pc-a"))!;
    assert.equal(await store.poll(a, true), undefined);
    assert.deepEqual(await store.poll(a2), []);
    assert.equal(await store.revoke("alice", "pc-a"), true);
    assert.equal(await store.poll(a2), undefined);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
