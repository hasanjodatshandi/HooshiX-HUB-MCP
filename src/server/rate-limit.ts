import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

// Counts requests per key in a fixed time window and caps how many keys are tracked.
// Returns 0 to allow a request, or the number of seconds to wait before retrying.
export function createRateLimiter(
  max: number,
  windowMs = 60_000,
  maxKeys = 4096,
) {
  let resetAt = 0;
  let counts = new Map<string, number>();
  return (key: string, now = Date.now()): number => {
    if (now >= resetAt) {
      counts = new Map();
      resetAt = now + windowMs;
    }
    const count = counts.get(key);
    if (
      (count ?? 0) >= max ||
      (count === undefined && counts.size >= maxKeys)
    ) {
      return Math.max(1, Math.ceil((resetAt - now) / 1000));
    }
    counts.set(key, (count ?? 0) + 1);
    return 0;
  };
}

// Uses a forwarded client IP only if it comes from a local connection and is a single valid IP.
// Otherwise uses the socket's peer address, or a shared fallback if it is unavailable.
export function clientRateKey(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "";
  const forwarded = req.headers["x-forwarded-for"];
  // Only the local, public-facing proxy may provide a single client IP.
  if (
    (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
    typeof forwarded === "string" &&
    isIP(forwarded.trim())
  ) {
    return forwarded.trim();
  }
  return peer || "unknown";
}

// Sends HTTP 429 with a JSON error and a Retry-After header in seconds.
export function replyRateLimited(res: ServerResponse, retryAfter: number) {
  res.writeHead(429, {
    "Retry-After": retryAfter,
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
  });
  res.end('{"error":"rate_limited"}');
}
