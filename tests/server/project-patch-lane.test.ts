import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceJobs } from "../../out/server/device-jobs.js";

test("patch apply is only consumed by the patch listener", async () => {
  const jobs = createDeviceJobs();
  try {
    const ordinary = new AbortController(),
      path = new AbortController(),
      patch = new AbortController();
    const old = jobs.next("device", ordinary.signal);
    const pathJob = jobs.next("device", path.signal, "path");
    assert.equal(jobs.patchReady("device"), false);
    const waiting = jobs.next("device", patch.signal, "patch");
    assert.equal(jobs.patchReady("device"), true);
    const result = jobs.run("device", {
      name: "project_apply_patch",
      input: { fixture: true },
      parseResult: (v) => v as { ok: boolean },
    });
    const job = await waiting;
    assert.equal(job?.operation.name, "project_apply_patch");
    ordinary.abort();
    path.abort();
    assert.equal(await old, undefined);
    assert.equal(await pathJob, undefined);
    assert.equal(await jobs.complete("device", job!.id, { ok: true }), true);
    assert.deepEqual(await result, { ok: true });
  } finally {
    await jobs.close();
  }
});
