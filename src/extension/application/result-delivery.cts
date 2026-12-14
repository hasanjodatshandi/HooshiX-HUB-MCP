import { setTimeout as sleep } from "node:timers/promises";
import { DeviceRequestError } from "../device-client.cjs";

const retryDelays = [250, 1000, 2000, 4000, 8000];
export type DeliveryResult = "sent" | "not_sent" | "unconfirmed";

/** Deliver one completed operation result; never submit or execute the operation. */
export async function uploadDeviceJobResult(
  upload: (signal: AbortSignal) => Promise<unknown>,
  session: AbortSignal,
  isCurrent: () => boolean,
  { budgetMs = 65_000, delays = retryDelays } = {},
): Promise<DeliveryResult> {
  if (!isCurrent() || session.aborted) return "not_sent";
  const signal = AbortSignal.any([session, AbortSignal.timeout(budgetMs)]);
  for (let attempt = 0; !signal.aborted && isCurrent(); attempt++) {
    try {
      await upload(signal);
      return "sent";
    } catch (error) {
      if (signal.aborted || !isCurrent()) break;
      if (
        error instanceof DeviceRequestError &&
        error.status !== 408 &&
        error.status !== 429 &&
        error.status < 500
      )
        break;
      const backoff = delays[Math.min(attempt, delays.length - 1)] ?? 1000;
      const retryAfter =
        error instanceof DeviceRequestError ? error.retryAfterMs : 0;
      try {
        await sleep(
          Math.min(2_147_483_647, Math.max(backoff, retryAfter)),
          undefined,
          { signal },
        );
      } catch {
        break;
      }
    }
  }
  return "unconfirmed";
}
