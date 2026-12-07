/**
 * Sets the hub-wide limit on active device jobs at startup to bound resource use.
 * Estimates the limit from available CPU and effective RAM, unless the operator
 * sets HOOSHIX_MAX_ACTIVE_JOBS. This is not a live load meter or a throughput
 * guarantee; the per-device limit is configured separately.
 */
import { availableParallelism, totalmem } from "node:os";

// A startup heuristic, not a measured throughput guarantee. An operator can override it.
export function deviceJobCapacity(
  override = process.env.HOOSHIX_MAX_ACTIVE_JOBS,
  cpu = availableParallelism(),
  ram = Math.min(totalmem(), process.constrainedMemory?.() || totalmem()),
) {
  if (override !== undefined && override !== "") {
    if (
      !/^\d+$/.test(override) ||
      Number(override) < 100 ||
      Number(override) > 20_000
    )
      throw new Error("HOOSHIX_MAX_ACTIVE_JOBS must be between 100 and 20000");
    return Number(override);
  }
  const gib = Math.floor(ram / 1024 ** 3);
  return Math.min(20_000, Math.max(256, Math.min(cpu * 1_000, gib * 1_000)));
}
