import assert from "node:assert/strict";
import test from "node:test";
import {
  heartbeatFailure,
  healthyHeartbeatDelay,
} from "../../out/extension/heartbeat-policy.cjs";

test("one delayed heartbeat keeps the recent connection and tries again within three seconds", () => {
  const retry = heartbeatFailure(0, 1000, 39_000, 0, 0.9);
  assert.equal(retry.streak, 1);
  assert.equal(retry.graceRemaining, 12_000);
  assert.ok(retry.delay >= 2_000 && retry.delay <= 3_000);
  assert.equal(healthyHeartbeatDelay(0), 27_000);
  assert.ok(healthyHeartbeatDelay(0.99) <= 33_000);
});

test("persistent failure leaves the grace period and recovers without minute-long retries", () => {
  assert.equal(heartbeatFailure(0, undefined, 0, 0, 0).graceRemaining, 0);
  assert.equal(heartbeatFailure(1, 1000, 51_000, 0, 0).graceRemaining, 0);
  const late = heartbeatFailure(20, 1000, 90_000, 0, 0.9);
  assert.equal(late.streak, 4);
  assert.ok(late.delay >= 16_000 && late.delay <= 24_000);
});

test("explicit hub throttling overrides the local retry cap", () => {
  const limited = heartbeatFailure(4, 1000, 10_000, 60_000, 0.8);
  assert.ok(limited.delay >= 60_000 && limited.delay <= 65_000);
});
