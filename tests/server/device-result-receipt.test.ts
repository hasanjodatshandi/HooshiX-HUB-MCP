import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceJobs } from "../../out/server/devices/application/job-queue.js";

test("a lost acknowledgement can be replayed only by the same device and executor with the same result", async () => {
  let time = 0;
  const jobs = createDeviceJobs(() => time);
  try {
    const reply = jobs.run("device-a", {
      name: "project_apply_patch",
      input: {},
      parseResult: (value) => value as { stdout: string },
    });
    const delivered = await jobs.next(
      "device-a",
      new AbortController().signal,
      "patch",
    );
    assert.ok(delivered);
    const payload = { stdout: "completed only once" };
    assert.equal(await jobs.complete("device-a", delivered.id, payload), true);
    assert.deepEqual(await reply, payload);
    assert.equal(await jobs.complete("device-a", delivered.id, payload), true);
    assert.equal(await jobs.complete("device-b", delivered.id, payload), false);
    assert.equal(
      await jobs.complete("device-a", delivered.id, payload, "other-executor"),
      false,
    );
    assert.equal(
      await jobs.complete("device-a", delivered.id, { stdout: "different" }),
      false,
    );
    time = 121_000;
    assert.equal(await jobs.complete("device-a", delivered.id, payload), false);
  } finally {
    await jobs.close();
  }
});
