import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLocalBackgroundRunner,
  previewUnit,
} from "../../out/extension/background-runner-linux.cjs";

test("Linux preview uses only the selected runtime, fixed packaged helper, and private heartbeat destination", () => {
  const unit = previewUnit(
    "/usr/bin/node",
    "/home/user/agent.cjs",
    "/home/user/heartbeat.json",
  );
  assert.match(
    unit,
    /^ExecStart=\/usr\/bin\/node \/home\/user\/agent\.cjs \/home\/user\/heartbeat\.json$/m,
  );
  assert.match(unit, /NoNewPrivileges=yes/);
  assert.match(unit, /WantedBy=default.target/);
  for (const unsafe of [
    "/tmp/a b",
    "/tmp/a\nExecStart=/bin/sh",
    "/tmp/%u",
    "/tmp/$NAME",
    "relative",
  ]) {
    assert.throws(() =>
      previewUnit(unsafe, "/tmp/agent.cjs", "/tmp/heartbeat.json"),
    );
  }
});

test("disabling a missing or foreign unit never invokes the service manager", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-runner-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = createLocalBackgroundRunner({
    unitDir: dir,
    storage: dir,
    bundledWorker: "/tmp/agent.cjs",
  });
  assert.equal(await manager.status(), "not_installed");
  if (process.platform !== "linux") return;
  assert.equal(await manager.disable(), "not_installed");
  writeFileSync(join(dir, "hooshix-background-preview.service"), "[Service]\n");
  await assert.rejects(manager.disable(), /unexpected_service/);
});
