import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DeviceRequestError,
  type createDeviceClient,
} from "../device-client.cjs";
import {
  healthyHeartbeatDelay,
  heartbeatFailure,
} from "../heartbeat-policy.cjs";
import type { DeviceJobPolling } from "./job-polling.cjs";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "checking"
  | "connected"
  | "retrying";

type ConnectionFolders = {
  epoch(): number;
  invalidate(): void;
  forget(token: string): Promise<void>;
  load(token: string): Promise<string | undefined>;
  restore(token: string, saved: string | undefined): void;
};

export function createConnectionSession({
  device,
  secrets,
  secretKey,
  folders,
  jobs,
  localWorkspaceAllowed,
  pairInBrowser,
  onStateChange,
  log,
  showLog,
  info,
  warn,
  error,
}: {
  device: Pick<
    ReturnType<typeof createDeviceClient>,
    "poll" | "disconnect" | "enrollBackgroundRunner"
  >;
  secrets: {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
  };
  secretKey: string;
  folders: ConnectionFolders;
  jobs: DeviceJobPolling;
  localWorkspaceAllowed: () => boolean;
  pairInBrowser: (signal: AbortSignal) => Promise<string | undefined>;
  onStateChange: () => void;
  log: (line: string) => void;
  showLog: () => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}) {
  let state: ConnectionState = "disconnected";
  let browserLogin: AbortController | undefined;
  let deviceToken: string | undefined;
  let polling: ReturnType<typeof setTimeout> | undefined;
  let retryHeartbeat: (() => void) | undefined;
  let heartbeatGrace: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pairing = false;
  let disconnecting = false;

  function updateState(next: ConnectionState, note?: string) {
    if (state !== next) {
      state = next;
      onStateChange();
    }
    if (note) log(note);
  }

  /**
   * Removes the current device key from VS Code SecretStorage so it cannot be reused on restart.
   * Returns whether the deletion succeeded; does not send a disconnect request to the hub.
   */
  async function clearSavedConnection(expected?: string) {
    try {
      if (expected !== undefined && (await secrets.get(secretKey)) !== expected)
        return true;
      await secrets.delete(secretKey);
      return true;
    } catch {
      log("HooshiX: could not clear the saved connection.");
      return false;
    }
  }

  // A successful heartbeat resets the retry streak; jitter spreads requests across clients.
  async function pollDevice(
    token: string,
    step: number,
    failures = 0,
    lastConfirmed?: number,
  ) {
    const isCurrent = () => token === deviceToken && step === generation;
    if (!isCurrent()) return;
    let delay = healthyHeartbeatDelay();
    let nextFailures = 0;
    let canRetryManually = false;
    try {
      await device.poll(token);
      if (!isCurrent()) return;
      if (state !== "connected")
        updateState("connected", "HooshiX: heartbeat confirmed by the hub.");
      lastConfirmed = performance.now();
      if (heartbeatGrace) clearTimeout(heartbeatGrace);
      heartbeatGrace = undefined;
      if (failures > 0) {
        jobs.wakeRetry();
        jobs.start(token);
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof DeviceRequestError && error.status === 401) {
        jobs.stop();
        if (heartbeatGrace) clearTimeout(heartbeatGrace);
        heartbeatGrace = undefined;
        deviceToken = undefined;
        disconnecting = true;
        updateState(
          "disconnected",
          "HooshiX: connection expired; use Connect HooshiX.",
        );
        try {
          await folders.forget(token).catch(() => undefined);
          await clearSavedConnection(token);
        } finally {
          disconnecting = false;
        }
        return;
      }
      const rateLimited =
        error instanceof DeviceRequestError && error.status === 429;
      const rateLimit = rateLimited ? error.retryAfterMs : 0;
      canRetryManually = !rateLimited;
      const failure = heartbeatFailure(
        failures,
        lastConfirmed,
        performance.now(),
        rateLimit,
      );
      delay = failure.delay;
      nextFailures = failure.streak;
      const reason =
        error instanceof DeviceRequestError
          ? "HTTP " + error.status
          : error instanceof Error && error.name === "TimeoutError"
            ? "request timed out"
            : error instanceof TypeError
              ? "network request failed"
              : "unexpected response";
      const showRetrying = () => {
        heartbeatGrace = undefined;
        if (isCurrent() && state !== "retrying")
          updateState(
            "retrying",
            "HooshiX: heartbeat failed (" + reason + "); retrying.",
          );
      };
      if (heartbeatGrace) clearTimeout(heartbeatGrace);
      if (state === "connected" && failure.graceRemaining > 0)
        heartbeatGrace = setTimeout(showRetrying, failure.graceRemaining);
      else showRetrying();
    }
    if (!isCurrent()) return;
    const next = () => {
      if (polling !== scheduled) return;
      polling = undefined;
      retryHeartbeat = undefined;
      void pollDevice(token, step, nextFailures, lastConfirmed);
    };
    const scheduled = setTimeout(next, delay);
    polling = scheduled;
    retryHeartbeat = canRetryManually
      ? () => {
          clearTimeout(scheduled);
          next();
        }
      : undefined;
  }

  /**
   * Handles Connect HooshiX in a trusted local workspace without starting a duplicate connection.
   * Pairs the device in the browser, saves the device key in VS Code SecretStorage,
   * and starts polling. The first successful poll marks the connection as connected.
   */
  async function connectDevice() {
    if (!localWorkspaceAllowed() || pairing || disconnecting) return;
    if (deviceToken) {
      if (state === "retrying" && retryHeartbeat) {
        info("Retrying the HooshiX connection now.");
        retryHeartbeat();
        return;
      }
      info(
        state === "connected"
          ? "HooshiX is connected."
          : "Checking the HooshiX connection.",
      );
      return;
    }
    pairing = true;
    const step = ++generation;
    const controller = new AbortController();
    browserLogin = controller;
    try {
      const saved = await Promise.resolve(secrets.get(secretKey)).catch(
        () => undefined,
      );
      if (step !== generation) return;
      if (saved) {
        const restoreEpoch = folders.epoch();
        let valid = true;
        try {
          await device.poll(saved);
        } catch (error) {
          // A temporary network error shouldn't create a second registration.
          valid = !(
            error instanceof DeviceRequestError && error.status === 401
          );
        }
        if (step !== generation) return;
        if (valid) {
          const localFolders = await folders.load(saved).catch(() => undefined);
          if (step !== generation || !localWorkspaceAllowed()) return;
          if (restoreEpoch === folders.epoch())
            folders.restore(saved, localFolders);
          deviceToken = saved;
          jobs.start(saved);
          updateState(
            "checking",
            "HooshiX: checking the saved device connection.",
          );
          void pollDevice(saved, step);
          return;
        }
      }
      updateState("connecting", "HooshiX: requesting browser authorization.");
      const token = await pairInBrowser(controller.signal);
      if (!token) return;
      if (step !== generation) {
        await device.disconnect(token).catch(() => undefined);
        return;
      }
      try {
        await secrets.store(secretKey, token);
      } catch {
        log(
          "HooshiX: secure storage unavailable; this connection will not survive restart.",
        );
      }
      if (step !== generation) {
        await clearSavedConnection(token);
        await device.disconnect(token).catch(() => undefined);
        return;
      }
      deviceToken = token;
      jobs.start(token);
      updateState(
        "checking",
        "HooshiX: device registered; verifying heartbeat.",
      );
      void pollDevice(token, step);
    } catch {
      if (step !== generation) return;
      updateState(
        "disconnected",
        "HooshiX: browser login or device registration failed.",
      );
      showLog();
      error("Could not connect to HooshiX. See Output → HooshiX for details.");
    } finally {
      if (browserLogin === controller) browserLogin = undefined;
      if (step === generation && !deviceToken && state === "connecting")
        updateState("disconnected");
      pairing = false;
    }
  }

  // Stop locally right away, even if the hub is unreachable.
  function stopPolling() {
    jobs.stop();
    folders.invalidate();
    generation++;
    browserLogin?.abort();
    if (polling) clearTimeout(polling);
    polling = undefined;
    retryHeartbeat = undefined;
    if (heartbeatGrace) clearTimeout(heartbeatGrace);
    heartbeatGrace = undefined;
    const token = deviceToken;
    deviceToken = undefined;
    return token;
  }

  /**
   * Stops polling immediately, updates the sidebar, and tries to remove the saved device key.
   * If a device key was active, asks the hub to disconnect and reports whether it confirmed.
   * Without an active key, reports that the extension was not connected.
   * Warns separately if the saved key could not be removed.
   */
  async function disconnectDevice() {
    if (disconnecting) return;
    disconnecting = true;
    const token = stopPolling();
    updateState(
      "disconnected",
      "HooshiX: this VS Code stopped sending heartbeats.",
    );
    try {
      const storedToken =
        token ??
        (await Promise.resolve(secrets.get(secretKey)).catch(() => undefined));
      const foldersCleared = storedToken
        ? await folders.forget(storedToken).then(
            () => true,
            () => false,
          )
        : true;
      const savedCleared = await clearSavedConnection();
      if (storedToken) {
        try {
          await device.disconnect(storedToken);
          log("HooshiX: disconnect confirmed by the hub.");
          info("Disconnected from HooshiX.");
        } catch {
          log(
            "HooshiX: hub could not confirm disconnect; heartbeat has stopped.",
          );
          info(
            "Disconnected from this VS Code window. The hub has not confirmed the disconnect.",
          );
        }
      } else {
        info("HooshiX is not connected.");
      }
      if (!foldersCleared)
        warn("Saved project folders could not be removed from secure storage.");
      if (!savedCleared)
        warn("Disconnected, but the saved connection could not be removed.");
    } finally {
      disconnecting = false;
    }
  }

  return {
    getState: () => state,
    getToken: () => deviceToken,
    getGeneration: () => generation,
    connect: connectDevice,
    disconnect: disconnectDevice,
    stop: stopPolling,
    async restore(localToolsEnabled: () => boolean) {
      const step = generation;
      const restoreEpoch = folders.epoch();
      try {
        const token = await secrets.get(secretKey);
        if (!token || step !== generation) return;
        const saved = await folders.load(token);
        if (step !== generation || !localWorkspaceAllowed()) return;
        if (restoreEpoch === folders.epoch()) folders.restore(token, saved);
        deviceToken = token;
        if (localToolsEnabled()) jobs.start(token);
        updateState(
          "checking",
          "HooshiX: checking the saved device connection.",
        );
        void pollDevice(token, step);
      } catch {
        log("HooshiX: secure storage unavailable; use Connect HooshiX.");
      }
    },
    async enrollRunner(waiting: () => void) {
      const token = deviceToken;
      if (!token || !localWorkspaceAllowed())
        throw new Error("hub_connection_required");
      // Wait for the existing reconnect loop before submitting enrollment once.
      for (let attempt = 0; state !== "connected" && attempt < 24; attempt++) {
        waiting();
        await sleep(500);
        if (deviceToken !== token || !localWorkspaceAllowed())
          throw new Error("hub_connection_required");
      }
      if (state !== "connected") throw new Error("hub_connection_not_ready");
      try {
        const credential = await device.enrollBackgroundRunner(token);
        if (deviceToken !== token || !localWorkspaceAllowed())
          throw new Error("hub_connection_required");
        return credential;
      } catch (error) {
        if (error instanceof DeviceRequestError)
          throw new Error("hub_enrollment_http_" + error.status);
        if (error instanceof Error && error.name === "TimeoutError")
          throw new Error("hub_enrollment_timeout");
        if (error instanceof TypeError)
          throw new Error("hub_enrollment_network_error");
        throw error;
      }
    },
  };
}

export type ConnectionSession = ReturnType<typeof createConnectionSession>;
