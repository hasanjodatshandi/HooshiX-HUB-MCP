import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDeviceJobs } from "../../out/server/device-jobs.js";
import { openDeviceJobStore } from "../../out/server/device-job-store.js";
import { deviceJobCapacity } from "../../out/server/device-job-capacity.js";

test("SQLite retains background results and records interrupted jobs without replaying them", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-job-store-"));
  const path = join(root, "queue.sqlite");
  let store = await openDeviceJobStore(path);
  const fixture = {
    name: "fixture_count",
    input: { value: 7 },
    parseResult(value: unknown) {
      return value &&
        typeof value === "object" &&
        "count" in value &&
        value.count === 7
        ? { count: 7 }
        : undefined;
    },
  };
  try {
    assert.equal(await store.add("done", "alice", fixture, true, 1000), true);
    assert.equal(await store.dispatch("done"), true);
    assert.equal(await store.finish("done", { count: 7 }, true), true);
    assert.equal(
      await store.add("pending", "alice", fixture, true, 1000),
      true,
    );
    assert.equal(await store.dispatch("pending"), true);
    await store.close();
    store = await openDeviceJobStore(path);
    assert.deepEqual(await store.result("alice", "done"), {
      operation: "fixture_count",
      status: "complete",
      result: { count: 7 },
    });
    assert.equal(await store.result("bob", "done"), undefined);
    assert.deepEqual(await store.result("alice", "pending"), {
      operation: "fixture_count",
      status: "failed",
      result: { error: "job_interrupted" },
    });
    const queue = createDeviceJobs(Date.now, store, 5000);
    const job = await queue.submit("alice", "device", fixture);
    assert.ok(job);
    assert.equal((await store.result("alice", job.jobId))?.status, "queued");
    assert.equal(
      (await queue.next("device", new AbortController().signal))?.id,
      job.jobId,
    );
    assert.equal((await store.result("alice", job.jobId))?.status, "running");
    assert.equal(await queue.complete("device", job.jobId, { count: 7 }), true);
    assert.equal((await store.result("alice", job.jobId))?.status, "complete");
    await queue.close();
    store = await openDeviceJobStore(path);
    assert.equal((await store.result("alice", job.jobId))?.status, "complete");
  } finally {
    await store.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("global job capacity scales with CPU and RAM or accepts an explicit bound", () => {
  assert.equal(deviceJobCapacity("", 8, 5 * 1024 ** 3), 5000);
  assert.equal(deviceJobCapacity("", 2, 16 * 1024 ** 3), 2000);
  assert.equal(deviceJobCapacity("6000", 2, 1 * 1024 ** 3), 6000);
  assert.throws(() => deviceJobCapacity("90000"));
});
