import deviceJobConfig from "../../device-job-config.json";
import { projectPathJobName } from "../../shared/project-path-rules.cjs";
import {
  DeviceRequestError,
  type createDeviceClient,
} from "../device-client.cjs";
import {
  executeDeviceJob,
  hasEnabledDeviceJobHandler,
  type DeviceJobContext,
} from "../device-job-handlers.cjs";
import { setTimeout as sleep } from "node:timers/promises";

import { uploadDeviceJobResult } from "./result-delivery.cjs";
export { uploadDeviceJobResult } from "./result-delivery.cjs";

export function createDeviceJobPolling(
  device: Pick<
    ReturnType<typeof createDeviceClient>,
    "nextDeviceJob" | "finishDeviceJob"
  >,
  canUseDevice: (token: string) => boolean,
  createContext: (token: string, isCurrent: () => boolean) => DeviceJobContext,
) {
  let deviceJobs: AbortController | undefined;
  let receipts: { token: string; stop: AbortController } | undefined;
  let wakeDeviceJobRetry: (() => void) | undefined;
  const activeDeviceJobs = new Set<Promise<void>>();

  function startDeviceJobs(token: string) {
    const context = createContext(token, () => isCurrent());
    if (
      deviceJobs ||
      !canUseDevice(token) ||
      !hasEnabledDeviceJobHandler(context)
    )
      return;
    if (receipts?.token !== token) {
      receipts?.stop.abort();
      receipts = { token, stop: new AbortController() };
    }
    const receiptSignal = receipts.stop.signal;
    const controller = new AbortController();
    deviceJobs = controller;
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && canUseDevice(token);
    // Receiving another job does not wait for this job's execution or result upload.
    function launch(
      job: NonNullable<Awaited<ReturnType<typeof device.nextDeviceJob>>>,
    ) {
      const task = (async () => {
        const execution = await executeDeviceJob(job, context);
        if (!execution) return;
        execution.delivery(
          await uploadDeviceJobResult(
            (deliverySignal) =>
              device.finishDeviceJob(
                token,
                job.id,
                execution.result,
                deliverySignal,
              ),
            receiptSignal,
            () => canUseDevice(token),
          ),
        );
      })().catch(() => undefined);
      activeDeviceJobs.add(task);
      void task.then(() => activeDeviceJobs.delete(task));
    }
    const pollSpecial = (lane: "patch" | "path", name: string) =>
      void (async () => {
        while (isCurrent()) {
          try {
            const job = await device.nextDeviceJob(token, signal, lane);
            if (!isCurrent()) return;
            if (job?.operation.name === name) launch(job);
            else await sleep(1000, undefined, { signal });
          } catch (error) {
            if (
              !isCurrent() ||
              (error instanceof DeviceRequestError &&
                [401, 404].includes(error.status))
            )
              return;
            await sleep(
              Math.min(
                2_147_483_647,
                Math.max(
                  15_000,
                  error instanceof DeviceRequestError ? error.retryAfterMs : 0,
                ),
              ),
              undefined,
              { signal },
            ).catch(() => undefined);
          }
        }
      })();
    pollSpecial("patch", "project_apply_patch");
    if (process.platform === "linux" || process.platform === "win32") {
      pollSpecial("path", projectPathJobName);
    }
    void (async () => {
      try {
        while (isCurrent()) {
          try {
            if (
              activeDeviceJobs.size >= deviceJobConfig.maxConcurrentDeviceJobs
            ) {
              await Promise.race(activeDeviceJobs);
              continue;
            }
            const job = await device.nextDeviceJob(token, signal);
            if (!isCurrent()) break;
            if (!job) {
              await sleep(1_000, undefined, { signal });
              continue;
            }
            launch(job);
          } catch (error) {
            if (
              signal.aborted ||
              (error instanceof DeviceRequestError &&
                [401, 404].includes(error.status))
            )
              break;
            const retry =
              error instanceof DeviceRequestError ? error.retryAfterMs : 0;
            const retryWait = new AbortController();
            const wake = () => retryWait.abort();
            const limited =
              error instanceof DeviceRequestError && error.status === 429;
            if (!limited) wakeDeviceJobRetry = wake;
            try {
              await sleep(
                Math.min(2_147_483_647, Math.max(15_000, retry)),
                undefined,
                { signal: AbortSignal.any([signal, retryWait.signal]) },
              );
            } catch {
              if (signal.aborted) break;
            } finally {
              if (wakeDeviceJobRetry === wake) wakeDeviceJobRetry = undefined;
            }
          }
        }
      } catch {
        // Cancelling the channel also cancels a pending retry.
      } finally {
        controller.abort();
        if (deviceJobs === controller) deviceJobs = undefined;
      }
    })();
  }

  /**
   * Stops the local job loop by aborting pending network waits and retries.
   * A deliberate stop (disconnect, disable, deactivation) also stops receipt uploads.
   * A network-loop restart alone leaves completed receipts eligible for delivery.
   */
  function stopDeviceJobs() {
    deviceJobs?.abort();
    deviceJobs = undefined;
    receipts?.stop.abort();
    receipts = undefined;
  }

  return {
    start: startDeviceJobs,
    stop: stopDeviceJobs,
    wakeRetry: () => wakeDeviceJobRetry?.(),
  };
}

export type DeviceJobPolling = ReturnType<typeof createDeviceJobPolling>;
