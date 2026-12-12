import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import runner from "../../out/extension/background-runner-sync.cjs";

test("Runner resends the same acknowledged job after a lost response and respects two slots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-runner-sync-"));
  const file = join(dir, "local.sqlite");
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const pushed: object[] = [];
  let lost = true;
  const transport = async (route: "poll" | "report", body?: object) => {
    if (route === "poll")
      return {
        jobs: ids.map((id) => ({
          id,
          status: "queued",
          operation: "validate_sample_data",
        })),
      };
    pushed.push(body!);
    if (lost) {
      lost = false;
      throw new Error("response lost");
    }
    return { ok: true };
  };
  let local = await runner.openRunnerSync(file, transport);
  try {
    await assert.rejects(local.sync(), /response lost/);
    await local.close();
    local = await runner.openRunnerSync(file, transport);
    await local.sync();
    assert.deepEqual(pushed[0], pushed[1]);
    assert.equal((await local.state(ids[0]!))?.seq, 1);
    assert.equal((await local.state(ids[1]!))?.seq, 1);
    assert.equal(await local.state(ids[2]!), undefined);
    assert.equal(
      await local.record(ids[0]!, "complete", 100, "validated"),
      true,
    );
    await local.sync(false);
    assert.equal(await local.state(ids[2]!), undefined);
    await local.sync();
    assert.equal((await local.state(ids[2]!))?.seq, 1);
  } finally {
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
