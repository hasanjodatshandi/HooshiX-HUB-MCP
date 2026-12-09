import deviceJobConfig from "./device-job-config.json";
import vscode = require("vscode");
import { createHash } from "node:crypto";
import {
  approveProjectDelete,
  approveProjectWrite,
} from "./extension/project-execute-ui.cjs";
import type { ProjectWriteRequest } from "./extension/project-file-job.cjs";
import { createLocalProjectFolders } from "./extension/project-folders.cjs";
import { chooseFolderProject } from "./extension/project-folder-picker.cjs";
import {
  isBroadDeviceFolder,
  resolveDeviceWorkFolder,
  type DeviceWorkFolderChoice,
} from "./extension/device-work-folder.cjs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  executeDeviceJob,
  hasEnabledDeviceJobHandler,
} from "./extension/device-job-handlers.cjs";
import { clearTimeout, setTimeout } from "node:timers";
import {
  createDeviceClient,
  DeviceRequestError,
} from "./extension/device-client.cjs";
import { createDeviceLogin } from "./extension/device-login.cjs";
import {
  healthyHeartbeatDelay,
  heartbeatFailure,
} from "./extension/heartbeat-policy.cjs";
import {
  createConnectionView,
  type ConnectionState,
} from "./extension/connection-view.cjs";
import { executeSudoCommand } from "./extension/terminal.cjs";
import { createBackgroundRunnerControls } from "./extension/background-runner-controls.cjs";

const connectionConfig = require("./connection-config.json") as {
  issuer: string;
  clientId: string;
  origin: string;
};
const device = createDeviceClient(
  connectionConfig.origin,
  connectionConfig.issuer,
);
// Each hub URL has its own saved connection key.
const secretKey =
  "hooshix.hub.device.v2:" + new URL(connectionConfig.origin).host;

let state: ConnectionState = "disconnected";
let output: vscode.OutputChannel;
let secrets: vscode.SecretStorage;
let view: ReturnType<typeof createConnectionView>;
let browserLogin: AbortController | undefined;
let deviceToken: string | undefined;
let polling: ReturnType<typeof setTimeout> | undefined;
let heartbeatGrace: ReturnType<typeof setTimeout> | undefined;
let wakeDeviceJobRetry: (() => void) | undefined;
let generation = 0;
let pairing = false;
let disconnecting = false;
let workFolder: string | undefined;
let deviceJobs: AbortController | undefined;
const activeDeviceJobs = new Set<Promise<void>>();
const projectFolders = createLocalProjectFolders();
let folderSecretWrites: Promise<void> = Promise.resolve();
let projectFolderRestoreEpoch = 0;
const projectNamespace = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const savedProjectFoldersKey = (token: string) =>
  secretKey + ":project-folders:" + projectNamespace(token);

function queueFolderSecretWrite(action: () => Thenable<void>) {
  const operation = folderSecretWrites.then(action);
  folderSecretWrites = operation.catch(() => undefined);
  return operation;
}

function persistProjectFolders(token: string) {
  const snapshot = projectFolders.snapshot(projectNamespace(token));
  return queueFolderSecretWrite(() =>
    secrets.store(savedProjectFoldersKey(token), snapshot),
  );
}

function forgetProjectFolders(token: string) {
  projectFolderRestoreEpoch++;
  projectFolders.clearAll();
  return queueFolderSecretWrite(() =>
    secrets.delete(savedProjectFoldersKey(token)),
  );
}

const selectingProjects = new Set<string>();
const workFolderSetting =
  "hooshix.device.workFolder:" + connectionConfig.origin;

/**
 * Returns a short error label instead of exposing the original error message.
 * Keeps recognized HTTP and OAuth codes, labels timeouts and cancellations,
 * and returns "unavailable" for anything else.
 */
function safeErrorCode(error: unknown) {
  if (!(error instanceof Error)) return "unavailable";
  const code = error.message.match(
    /^(?:Preview request rejected: (\d{3})|Device OAuth: ([a-z_]+))$/,
  );
  if (code?.[1]) return "HTTP " + code[1];
  if (code?.[2]) return code[2];
  return error.name === "TimeoutError"
    ? "timeout"
    : error.name === "AbortError"
      ? "cancelled"
      : "unavailable";
}

/**
 * Updates the local connection state and refreshes the sidebar only if it changes.
 * Logs any supplied note to the HooshiX output channel, even if the state is unchanged.
 * Does not send a request to the hub.
 */
function updateState(next: ConnectionState, note?: string) {
  if (state !== next) {
    state = next;
    view.refresh();
  }
  if (note) output.appendLine(note);
}

/**
 * Removes the current device key from VS Code SecretStorage so it cannot be reused on restart.
 * Returns whether the deletion succeeded; does not send a disconnect request to the hub.
 */
async function clearSavedConnection() {
  try {
    await secrets.delete(secretKey);
    return true;
  } catch {
    output.appendLine("HooshiX: could not clear the saved connection.");
    return false;
  }
}

/**
 * Starts a device-initiated connection for receiving jobs without changing the heartbeat.
 * Runs supported operations concurrently through their registered handlers,
 * then returns the result to the hub only while the same trusted connection is active.
 * Does not decide whether an MCP request runs in the background.
 */
function startDeviceJobs(token: string) {
  const namespace = projectNamespace(token);
  const context = {
    workFolder,
    resolveProjectRead: async ({
      projectId,
      folderGrantId,
    }: {
      projectId: string;
      folderGrantId: string;
    }) => {
      if (
        !isCurrent() ||
        !projectFolders.canExecute(namespace, projectId, folderGrantId)
      )
        return undefined;
      const root = await projectFolders.resolve(
        namespace,
        projectId,
        folderGrantId,
      );
      return isCurrent() &&
        projectFolders.canExecute(namespace, projectId, folderGrantId)
        ? root
        : undefined;
    },
    approveProjectDelete: (
      request: import("./extension/project-delete-job.cjs").ProjectDeleteRequest,
    ) =>
      approveProjectDelete(projectFolders, namespace, request, () =>
        isCurrent(),
      ),
    approveProjectWrite: (request: ProjectWriteRequest) =>
      approveProjectWrite(projectFolders, namespace, request, () =>
        isCurrent(),
      ),
    log: (line: string) => output.appendLine(line),
  };
  if (
    deviceJobs ||
    !localWorkspaceAllowed() ||
    !hasEnabledDeviceJobHandler(context)
  )
    return;
  const controller = new AbortController();
  deviceJobs = controller;
  const { signal } = controller;
  const isCurrent = () =>
    !signal.aborted && token === deviceToken && localWorkspaceAllowed();
  // Receiving another job does not wait for this job's execution or result upload.
  function launch(
    job: NonNullable<Awaited<ReturnType<typeof device.nextDeviceJob>>>,
  ) {
    const task = (async () => {
      const execution = await executeDeviceJob(job, {
        ...context,
        // Recheck the connection and approved folder before publishing a new file.
        canWrite: () => isCurrent() && workFolder === context.workFolder,
        // A modal approval can take time; recheck before running the privileged command.
        runSudoCommand: async (command: string) =>
          isCurrent() && workFolder === context.workFolder
            ? runApprovedSudo(
                command,
                () => isCurrent() && workFolder === context.workFolder,
              )
            : { error: "sudo_cancelled" },
        hasUnsavedChanges: (path) =>
          vscode.workspace.textDocuments.some(
            (doc) =>
              doc.uri.scheme === "file" &&
              doc.uri.fsPath === path &&
              doc.isDirty,
          ),
      });
      if (!execution) return;
      if (!isCurrent()) {
        execution.delivery("not_sent");
        return;
      }
      try {
        await device.finishDeviceJob(token, job.id, execution.result, signal);
        execution.delivery("sent");
      } catch {
        execution.delivery("unconfirmed");
      }
    })().catch(() => undefined);
    activeDeviceJobs.add(task);
    void task.then(() => activeDeviceJobs.delete(task));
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
      if (deviceJobs === controller) deviceJobs = undefined;
    }
  })();
}

/**
 * Stops the local job loop by aborting pending network waits and retries.
 * Clears the controller so a new loop can start. It does not clear the hub queue
 * or interrupt a file read already in progress; the stopped loop won't send its result.
 */
function stopDeviceJobs() {
  deviceJobs?.abort();
  deviceJobs = undefined;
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
  try {
    await device.poll(token);
    if (!isCurrent()) return;
    if (state !== "connected")
      updateState("connected", "HooshiX: heartbeat confirmed by the hub.");
    lastConfirmed = performance.now();
    if (heartbeatGrace) clearTimeout(heartbeatGrace);
    heartbeatGrace = undefined;
    if (failures > 0) {
      wakeDeviceJobRetry?.();
      startDeviceJobs(token);
    }
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof DeviceRequestError && error.status === 401) {
      stopDeviceJobs();
      if (heartbeatGrace) clearTimeout(heartbeatGrace);
      heartbeatGrace = undefined;
      deviceToken = undefined;
      disconnecting = true;
      updateState(
        "disconnected",
        "HooshiX: connection expired; use Connect HooshiX.",
      );
      try {
        await forgetProjectFolders(token).catch(() => undefined);
        await clearSavedConnection();
      } finally {
        disconnecting = false;
      }
      return;
    }
    const rateLimit =
      error instanceof DeviceRequestError && error.status === 429
        ? error.retryAfterMs
        : 0;
    const failure = heartbeatFailure(
      failures,
      lastConfirmed,
      performance.now(),
      rateLimit,
    );
    delay = failure.delay;
    nextFailures = failure.streak;
    const showRetrying = () => {
      heartbeatGrace = undefined;
      if (isCurrent() && state !== "retrying")
        updateState(
          "retrying",
          "HooshiX: heartbeat did not reach the hub; retrying.",
        );
    };
    if (heartbeatGrace) clearTimeout(heartbeatGrace);
    if (state === "connected" && failure.graceRemaining > 0)
      heartbeatGrace = setTimeout(showRetrying, failure.graceRemaining);
    else showRetrying();
  }
  if (isCurrent())
    polling = setTimeout(
      () => void pollDevice(token, step, nextFailures, lastConfirmed),
      delay,
    );
}

/**
 * Shows the sign-in code in VS Code and opens the browser for authorization.
 * Uses the approved sign-in token to register this device with the hub.
 * Returns the device key; the caller saves it and starts sending heartbeats.
 */
async function pairInBrowser(signal: AbortSignal) {
  const login = createDeviceLogin(connectionConfig);
  const session = await login.start(signal);
  const choice = await vscode.window.showInformationMessage(
    "Approve HooshiX sign-in only if the browser shows this code: " +
      session.userCode,
    { modal: true },
    "Open sign-in page",
  );
  if (!choice || signal.aborted) return;
  if (
    !(await vscode.env.openExternal(vscode.Uri.parse(session.verificationUrl)))
  )
    return;
  const token = await login.finish(session, signal);
  if (signal.aborted) return;
  // Save only the device key, never the sign-in token.
  return device.pairOAuth(token);
}

function localWorkspaceAllowed() {
  return !vscode.env.remoteName && vscode.workspace.isTrusted;
}

function waitForTerminalShellIntegration(
  terminal: vscode.Terminal,
  timeoutMs = 10_000,
): Promise<vscode.TerminalShellIntegration | undefined> {
  if (terminal.shellIntegration)
    return Promise.resolve(terminal.shellIntegration);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: vscode.Disposable | undefined;
    const finish = (integration?: vscode.TerminalShellIntegration) => {
      if (timer) clearTimeout(timer);
      subscription?.dispose();
      resolve(integration);
    };
    subscription = vscode.window.onDidChangeTerminalShellIntegration(
      (event) => {
        if (event.terminal === terminal) finish(event.shellIntegration);
      },
    );
    if (terminal.shellIntegration) {
      finish(terminal.shellIntegration);
      return;
    }
    timer = setTimeout(() => finish(), timeoutMs);
  });
}

// Keep the approval prompt on one short line so the request cannot hide text.
function commandPreview(command: string) {
  const flat = command.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return flat.length > 300 ? flat.slice(0, 300) + "…" : flat;
}

async function runApprovedSudo(
  command: string,
  stillAllowed: () => boolean = localWorkspaceAllowed,
) {
  if (!stillAllowed()) return { error: "sudo_cancelled" };
  const approval = await vscode.window.showWarningMessage(
    `A device request wants to run: ${commandPreview(command)}`,
    {
      modal: true,
      detail:
        "The command will run with sudo in a visible local VS Code terminal after you enter your password.",
    },
    "Run command",
  );
  if (approval !== "Run command" || !stillAllowed())
    return { error: "sudo_cancelled" };

  const terminal = vscode.window.createTerminal({
    name: "HooshiX sudo command",
    ...(workFolder ? { cwd: workFolder } : {}),
  });
  terminal.show();
  const integration = await waitForTerminalShellIntegration(terminal);
  if (!integration) {
    terminal.dispose();
    return { error: "interactive_terminal_unavailable" };
  }
  const shellIntegration = {
    executeCommand(executable: string, args: string[]) {
      const execution = integration.executeCommand(executable, args);
      let subscription: vscode.Disposable | undefined;
      const exitCode = new Promise<number | undefined>((resolve) => {
        subscription = vscode.window.onDidEndTerminalShellExecution((event) => {
          if (event.terminal !== terminal || event.execution !== execution)
            return;
          subscription?.dispose();
          resolve(event.exitCode);
        });
      });
      return {
        read: () => execution.read(),
        exitCode,
        dispose: () => subscription?.dispose(),
      };
    },
  };
  return executeSudoCommand(command, terminal, shellIntegration, () =>
    vscode.window.showInputBox({
      title: "sudo authentication",
      prompt: "Enter your sudo password. It stays in this VS Code window.",
      password: true,
      ignoreFocusOut: true,
    }),
  );
}

/**
 * Handles Connect HooshiX in a trusted local workspace without starting a duplicate connection.
 * Pairs the device in the browser, saves the device key in VS Code SecretStorage,
 * and starts polling. The first successful poll marks the connection as connected.
 */
async function connectDevice() {
  if (!localWorkspaceAllowed() || pairing || disconnecting) return;
  if (deviceToken) {
    void vscode.window.showInformationMessage(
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
      output.appendLine(
        "HooshiX: secure storage unavailable; this connection will not survive restart.",
      );
    }
    if (step !== generation) {
      await clearSavedConnection();
      await device.disconnect(token).catch(() => undefined);
      return;
    }
    deviceToken = token;
    startDeviceJobs(token);
    updateState("checking", "HooshiX: device registered; verifying heartbeat.");
    void pollDevice(token, step);
  } catch {
    if (step !== generation) return;
    updateState(
      "disconnected",
      "HooshiX: browser login or device registration failed.",
    );
    output.show(true);
    void vscode.window.showErrorMessage(
      "Could not connect to HooshiX. See Output → HooshiX for details.",
    );
  } finally {
    if (browserLogin === controller) browserLogin = undefined;
    if (step === generation && !deviceToken && state === "connecting")
      updateState("disconnected");
    pairing = false;
  }
}

// Stop locally right away, even if the hub is unreachable.
function stopPolling() {
  stopDeviceJobs();
  projectFolders.clearAll();
  generation++;
  browserLogin?.abort();
  if (polling) clearTimeout(polling);
  polling = undefined;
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
      ? await forgetProjectFolders(storedToken).then(
          () => true,
          () => false,
        )
      : true;
    const savedCleared = await clearSavedConnection();
    if (token) {
      try {
        await device.disconnect(token);
        output.appendLine("HooshiX: disconnect confirmed by the hub.");
        void vscode.window.showInformationMessage("Disconnected from HooshiX.");
      } catch {
        output.appendLine(
          "HooshiX: hub could not confirm disconnect; heartbeat has stopped.",
        );
        void vscode.window.showInformationMessage(
          "Disconnected from this VS Code window. The hub has not confirmed the disconnect.",
        );
      }
    } else {
      void vscode.window.showInformationMessage("HooshiX is not connected.");
    }
    if (!foldersCleared)
      void vscode.window.showWarningMessage(
        "Saved project folders could not be removed from secure storage.",
      );
    if (!savedCleared)
      void vscode.window.showWarningMessage(
        "Disconnected, but the saved connection could not be removed.",
      );
  } finally {
    disconnecting = false;
  }
}

/**
 * Sets up the HooshiX sidebar and output channel and registers Connect and Disconnect.
 * In a trusted local workspace, looks for a device key in VS Code SecretStorage.
 * Starts polling with a saved key; the first successful poll marks the connection as
 * connected. Without a saved key, waits for the user to select Connect.
 */
export async function activate(context: vscode.ExtensionContext) {
  state = "disconnected";
  output = vscode.window.createOutputChannel("HooshiX");
  secrets = context.secrets;
  workFolder = undefined;
  let folderRevision = 0;
  const localFolders = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .filter(({ uri }) => uri.scheme === "file")
      .map(({ uri }) => uri.fsPath);
  const choice = () =>
    context.workspaceState?.get<DeviceWorkFolderChoice>(workFolderSetting);
  async function refreshWorkFolder() {
    const revision = ++folderRevision;
    stopDeviceJobs();
    workFolder = undefined;
    const root = localWorkspaceAllowed()
      ? await resolveDeviceWorkFolder(choice(), localFolders())
      : undefined;
    if (revision !== folderRevision || !localWorkspaceAllowed()) return;
    workFolder = root;
    if (deviceToken) startDeviceJobs(deviceToken);
  }
  const runner = createBackgroundRunnerControls(context, {
    origin: connectionConfig.origin,
    async enrollment(waiting) {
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
  });
  view = createConnectionView(
    () => state,
    () => deviceToken,
    device,
    runner.visible ? runner : undefined,
  );
  context.subscriptions.push(
    output,
    view,
    ...runner.subscriptions,
    secrets.onDidChange(({ key }) => {
      const token = deviceToken;
      if (!token || key !== savedProjectFoldersKey(token)) return;
      void Promise.resolve(secrets.get(key)).then(
        (raw) => {
          if (!raw && deviceToken === token) {
            projectFolderRestoreEpoch++;
            projectFolders.clearAll();
          }
        },
        () => {
          if (deviceToken === token) {
            projectFolderRestoreEpoch++;
            projectFolders.clearAll();
          }
        },
      );
    }),
    vscode.commands.registerCommand("hooshixHub.connect", connectDevice),
    vscode.commands.registerCommand("hooshixHub.disconnect", disconnectDevice),
    vscode.commands.registerCommand(
      "hooshixHub.selectProjectFolder",
      async () => {
        const token = deviceToken;
        const selectionGeneration = generation;
        const selectionFolderEpoch = projectFolderRestoreEpoch;
        const current = () =>
          token &&
          token === deviceToken &&
          generation === selectionGeneration &&
          selectionFolderEpoch === projectFolderRestoreEpoch &&
          localWorkspaceAllowed();
        if (!token || !current()) {
          void vscode.window.showWarningMessage(
            "Connect HooshiX in a trusted local workspace first.",
          );
          return;
        }
        const selected = await chooseFolderProject(device, token, current);
        if (!selected || !current() || selectingProjects.has(selected.id))
          return;
        const projectId = selected.id;
        selectingProjects.add(projectId);
        try {
          const [chosen] =
            (await vscode.window.showOpenDialog({
              canSelectFolders: true,
              canSelectFiles: false,
              canSelectMany: false,
              openLabel: "Select Project Folder",
            })) ?? [];
          if (!chosen || chosen.scheme !== "file" || !current()) return;
          const root = await resolveDeviceWorkFolder(
            { mode: "custom", path: chosen.fsPath },
            [],
          );
          if (!root || (await isBroadDeviceFolder(root)) || !current()) {
            void vscode.window.showWarningMessage(
              "Choose the specific local project folder, not a drive root or home folder.",
            );
            return;
          }
          const modes = [
            { label: "Plan", value: "plan" as const },
            { label: "Design", value: "design" as const },
            {
              label: "Execute",
              value: "execute" as const,
            },
          ];
          const chosenMode = await vscode.window.showQuickPick(modes, {
            placeHolder: "Choose the mode for this project only",
          });
          if (!chosenMode || !current()) return;
          const approved = await vscode.window.showWarningMessage(
            "Link this folder to the selected HooshiX project in " +
              chosenMode.label +
              " mode?",
            {
              modal: true,
              detail:
                root +
                "\nProject: " +
                selected.name +
                " (" +
                projectId +
                ")" +
                "\nFile change prompts follow the hub policy.",
            },
            "Link This Folder",
          );
          if (
            !approved ||
            !current() ||
            (await resolveDeviceWorkFolder(
              { mode: "custom", path: chosen.fsPath },
              [],
            )) !== root
          )
            return;
          if (!current()) return;
          const namespace = projectNamespace(token);
          const folderGrantId = await projectFolders.select(
            namespace,
            projectId,
            root,
            chosenMode.value,
          );
          if (!folderGrantId || !current()) return;
          try {
            await device.bindProjectFolder(
              token,
              projectId,
              folderGrantId,
              chosenMode.value,
            );
            if (
              !current() ||
              !projectFolders.confirm(namespace, projectId, folderGrantId)
            )
              return;
            try {
              await persistProjectFolders(token);
            } catch {
              if (current())
                void vscode.window.showWarningMessage(
                  "The project folder is linked for this session, but could not be saved for restart.",
                );
              return;
            }
            if (current())
              void vscode.window.showInformationMessage(
                "HooshiX project folder linked.",
              );
          } catch {
            projectFolders.clear(namespace, projectId);
            if (current())
              await persistProjectFolders(token).catch(() => undefined);
            if (current())
              void vscode.window.showWarningMessage(
                "HooshiX could not confirm the project folder. No local grant remains active.",
              );
          }
        } finally {
          selectingProjects.delete(projectId);
        }
      },
    ),
    vscode.commands.registerCommand("hooshixHub.setWorkFolder", async () => {
      if (!localWorkspaceAllowed()) return;
      const selected = await vscode.window.showQuickPick(
        [
          { label: "Use Current Workspace", mode: "workspace" as const },
          { label: "Choose Another Folder", mode: "custom" as const },
        ],
        { placeHolder: "Choose the working folder for HooshiX local tools" },
      );
      if (!selected || !localWorkspaceAllowed()) return;
      let next: DeviceWorkFolderChoice = { mode: "workspace" };
      if (selected.mode === "custom") {
        const [folder] =
          (await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            openLabel: "Select Working Folder",
          })) ?? [];
        if (!folder || folder.scheme !== "file") return;
        next = { mode: "custom", path: folder.fsPath };
      }
      const root = await resolveDeviceWorkFolder(next, localFolders());
      if (!root || !localWorkspaceAllowed()) {
        void vscode.window.showWarningMessage(
          "Choose a local folder. To select a drive root or home folder, use Choose Another Folder.",
        );
        return;
      }
      const broad = await isBroadDeviceFolder(root);
      const proceed = await vscode.window.showWarningMessage(
        broad
          ? "This is a broad location. Authorized HooshiX tools can send accessible personal files from this location and its subfolders to ChatGPT."
          : "HooshiX tools may send data from this folder or its subfolders to ChatGPT when you use them.",
        {
          modal: true,
          detail:
            root +
            "\nEach tool's permissions and protected-path restrictions still apply.",
        },
        broad ? "Allow This Broad Location" : "Allow This Folder",
      );
      if (
        !proceed ||
        !localWorkspaceAllowed() ||
        (await resolveDeviceWorkFolder(next, localFolders())) !== root
      )
        return;
      await context.workspaceState.update(workFolderSetting, next);
      await refreshWorkFolder();
    }),
    vscode.commands.registerCommand(
      "hooshixHub.disableLocalTools",
      async () => {
        ++folderRevision;
        const token =
          deviceToken ??
          (await Promise.resolve(secrets.get(secretKey)).catch(
            () => undefined,
          ));
        projectFolderRestoreEpoch++;
        projectFolders.clearAll();
        workFolder = undefined;
        stopDeviceJobs();
        if (token) {
          await forgetProjectFolders(token).catch(() => {
            void vscode.window.showWarningMessage(
              "Local tools stopped, but saved project folders could not be removed.",
            );
          });
        }
        await context.workspaceState.update(workFolderSetting, {
          mode: "disabled",
        } satisfies DeviceWorkFolderChoice);
      },
    ),
  );
  if (!localWorkspaceAllowed()) return;
  if (vscode.workspace.onDidChangeWorkspaceFolders)
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(
        () => void refreshWorkFolder(),
      ),
    );
  await refreshWorkFolder();
  const step = generation;
  const restoreEpoch = projectFolderRestoreEpoch;
  try {
    const token = await secrets.get(secretKey);
    if (!token || step !== generation) return;
    const saved = await Promise.resolve(
      secrets.get(savedProjectFoldersKey(token)),
    ).catch(() => undefined);
    if (step !== generation || !localWorkspaceAllowed()) return;
    if (restoreEpoch === projectFolderRestoreEpoch)
      projectFolders.restore(projectNamespace(token), saved);
    deviceToken = token;
    startDeviceJobs(token);
    updateState("checking", "HooshiX: checking the saved device connection.");
    void pollDevice(token, step);
  } catch {
    output.appendLine(
      "HooshiX: secure storage unavailable; use Connect HooshiX.",
    );
  }
}

export function deactivate() {
  // Closing VS Code is not a disconnect; keep the key for the next launch.
  stopPolling();
}
