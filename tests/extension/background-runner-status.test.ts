import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

test("Runner switch is based on actual service state, including in-progress and failed states", () => {
  const local = createRequire(import.meta.url);
  const compiled = local.resolve(
    "../../out/extension/background-runner-controls.cjs",
  );
  const exports: Record<string, unknown> = {};
  runInNewContext(readFileSync(compiled, "utf8"), {
    exports,
    __dirname: dirname(compiled),
    require: (module: string) =>
      module === "vscode" ? {} : createRequire(compiled)(module),
  });
  const describe = exports.describeRunner as (state: {
    enabled: boolean;
    state: string;
  }) => { label: string; action?: string };
  for (const [enabled, state, label, action] of [
    [false, "stopped", "Disabled", "enable"],
    [true, "running", "Running", "disable"],
    [true, "stopped", "Enabled, not running", "disable"],
    [false, "draining", "Finishing current jobs…", undefined],
    [true, "unconfirmed", "Status unavailable", "disable"],
    [true, "conflict", "Service configuration mismatch", undefined],
    [true, "hub_auth_rejected", "Hub rejected Runner credentials", "disable"],
  ] as const) {
    const view = describe({ enabled, state });
    assert.equal(view.label, label);
    assert.equal(view.action, action);
  }
  assert.equal(
    exports.toggleRunnerCommand,
    "hooshixHub.toggleBackgroundRunner",
  );
});
