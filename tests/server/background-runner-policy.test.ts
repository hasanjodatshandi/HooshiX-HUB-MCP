import assert from "node:assert/strict";
import test from "node:test";
import { backgroundRunnerPolicy } from "../../out/server/background-runner-policy.js";

test("disabled runner stops claiming without terminating any running job", () => {
  assert.deepEqual(
    backgroundRunnerPolicy(false, { kind: "running", activeJobs: 2 }),
    { mode: "draining", canClaim: false, shouldStop: false },
  );
  assert.deepEqual(
    backgroundRunnerPolicy(false, { kind: "running", activeJobs: 0 }),
    { mode: "stopping", canClaim: false, shouldStop: true },
  );
  assert.deepEqual(backgroundRunnerPolicy(false, { kind: "stopped" }), {
    mode: "disabled",
    canClaim: false,
    shouldStop: false,
  });
});

test("enabling accepts claims only after the runner is confirmed online", () => {
  assert.deepEqual(backgroundRunnerPolicy(true, { kind: "stopped" }), {
    mode: "starting",
    canClaim: false,
    shouldStop: false,
  });
  assert.deepEqual(
    backgroundRunnerPolicy(true, { kind: "running", activeJobs: 0 }),
    { mode: "ready", canClaim: true, shouldStop: false },
  );
});

test("unreachable or invalid observations do not permit claims or report a stop", () => {
  for (const enabled of [false, true]) {
    const expected = {
      mode: "unconfirmed",
      canClaim: false,
      shouldStop: false,
    };
    assert.deepEqual(
      backgroundRunnerPolicy(enabled, { kind: "unreachable" }),
      expected,
    );
    for (const activeJobs of [-1, 0.5, Number.NaN]) {
      assert.deepEqual(
        backgroundRunnerPolicy(enabled, { kind: "running", activeJobs }),
        expected,
      );
    }
  }
});
