import assert from "node:assert/strict";
import test from "node:test";
import {
  parseTerminalResult,
  terminalJobName,
} from "../../out/shared/terminal.cjs";
import { createDeviceJobs } from "../../out/server/device-jobs.js";

test("the internal background queue preserves owner, status, result, and expiry", async () => {
  let now = 0;
  const queue = createDeviceJobs(() => now);
  try {
    // A fake operation proves that the queue has no dependency on file reading.
    const job = await queue.submit("alice", "fixture-device", {
      name: "fixture_count",
      input: { value: 3 },
      parseResult(input) {
        return input &&
          typeof input === "object" &&
          "count" in input &&
          typeof input.count === "number"
          ? { count: input.count }
          : undefined;
      },
    });
    assert.ok(job);
    assert.equal((await queue.result("alice", job.jobId))?.status, "queued");
    now += 23 * 60 * 60 * 1_000;
    assert.equal((await queue.result("alice", job.jobId))?.status, "queued");
    const sent = await queue.next(
      "fixture-device",
      new AbortController().signal,
    );
    assert.deepEqual(sent, {
      id: job.jobId,
      operation: { name: "fixture_count", input: { value: 3 } },
    });
    assert.equal((await queue.result("alice", job.jobId))?.status, "running");
    assert.equal(await queue.result("bob", job.jobId), undefined);
    const result = { count: 3 };
    assert.equal(
      await queue.complete("fixture-device", job.jobId, { count: "wrong" }),
      false,
    );
    assert.equal(
      await queue.complete("other-device", job.jobId, result),
      false,
    );
    assert.equal(
      await queue.complete("fixture-device", job.jobId, result),
      true,
    );
    assert.deepEqual(await queue.result("alice", job.jobId), {
      operation: "fixture_count",
      status: "complete",
      result,
    });
    now += 60 * 60 * 1_000;
    assert.equal(await queue.result("alice", job.jobId), undefined);
  } finally {
    await queue.close();
  }
});

test("one device can receive 100 jobs before any completion and return results out of order", async () => {
  const queue = createDeviceJobs();
  const operation = (index: number) => ({
    name: "fixture_count",
    input: { index },
    parseResult(value: unknown) {
      return value &&
        typeof value === "object" &&
        "count" in value &&
        value.count === index
        ? { count: index }
        : undefined;
    },
  });
  try {
    const pending = Array.from({ length: 100 }, (_, index) =>
      queue.run("one-device", operation(index)),
    );
    assert.deepEqual(await queue.run("one-device", operation(100)), {
      error: "device_unavailable",
    });
    const signal = new AbortController().signal;
    const jobs: { id: string; index: number }[] = [];
    for (let index = 0; index < 100; index++) {
      const job = await queue.next("one-device", signal);
      assert.ok(job);
      assert.equal(job.operation.input.index, index);
      jobs.push({ id: job.id, index });
    }
    assert.equal(new Set(jobs.map(({ id }) => id)).size, 100);
    for (const { id, index } of jobs.reverse())
      assert.equal(
        await queue.complete("one-device", id, { count: index }),
        true,
      );
    assert.deepEqual(
      await Promise.all(pending),
      Array.from({ length: 100 }, (_, count) => ({ count })),
    );
  } finally {
    await queue.close();
  }
});

test("the in-memory queue marks unsuccessful shell results as failed and keeps their output", async (t) => {
  const queue = createDeviceJobs();
  t.after(() => queue.close());
  for (const [exitCode, timedOut] of [
    [7, false],
    [null, true],
    [0, false],
  ] as const) {
    const job = await queue.submit("owner", "device", {
      name: terminalJobName,
      input: { command: "fixture" },
      parseResult: parseTerminalResult,
    });
    assert.ok(job);
    assert.equal(
      (await queue.next("device", new AbortController().signal))?.id,
      job.jobId,
    );
    const result = {
      stdout: "",
      stderr: "fixture",
      exitCode,
      timedOut,
      truncated: false,
    };
    assert.equal(await queue.complete("device", job.jobId, result), true);
    assert.deepEqual(await queue.result("owner", job.jobId), {
      operation: terminalJobName,
      status: exitCode === 0 && !timedOut ? "complete" : "failed",
      result,
    });
  }
});
