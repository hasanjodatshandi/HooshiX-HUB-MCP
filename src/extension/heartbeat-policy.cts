const GRACE_MS = 50_000;
const TIMER_LIMIT_MS = 2_147_483_647;
const retryWindowsMs = [
  [2_000, 3_000],
  [4_000, 6_000],
  [8_000, 12_000],
  [16_000, 24_000],
] as const;

function jitter(min: number, max: number, random: number) {
  return Math.min(max, min + Math.floor(random * (max - min + 1)));
}

export function healthyHeartbeatDelay(random = Math.random()) {
  return jitter(27_000, 33_000, random);
}

export function heartbeatFailure(
  failures: number,
  lastConfirmed: number | undefined,
  now: number,
  retryAfterMs = 0,
  random = Math.random(),
) {
  const streak = Math.min(failures + 1, retryWindowsMs.length);
  const [min, max] = retryWindowsMs[streak - 1]!;
  const localDelay = jitter(min, max, random);
  return {
    streak,
    delay: Math.min(
      TIMER_LIMIT_MS,
      Math.max(
        localDelay,
        retryAfterMs > 0 ? retryAfterMs + jitter(0, 5_000, random) : 0,
      ),
    ),
    graceRemaining:
      lastConfirmed === undefined
        ? 0
        : Math.max(0, GRACE_MS - (now - lastConfirmed)),
  };
}
