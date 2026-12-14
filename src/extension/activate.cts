import { join } from "node:path";
import vscode = require("vscode");
import {
  createConnectionSession,
  type ConnectionSession,
} from "./application/connection-session.cjs";
import { createDeviceJobPolling } from "./application/job-polling.cjs";
import { createBackgroundRunnerControls } from "./background-runner-controls.cjs";
import { createConnectionView } from "./connection-view.cjs";
import { createDeviceClient } from "./device-client.cjs";
import { createProjectFolderStorage } from "./infrastructure/project-folder-storage.cjs";
import { deviceInstallationId } from "./infrastructure/device-installation.cjs";
import { createLocalProjectFolders } from "./project-folders.cjs";
import { createDeviceJobContext } from "./ui/device-job-context.cjs";
import { registerProjectFolderCommand } from "./ui/select-project-folder.cjs";
import { pairInBrowser } from "./ui/sign-in.cjs";
import { createWorkFolderControls } from "./ui/work-folder-controls.cjs";

type ConnectionConfig = Parameters<typeof pairInBrowser>[0] & {
  origin: string;
};

export function createExtensionSession(
  context: vscode.ExtensionContext,
  config: ConnectionConfig,
) {
  const storage = context.globalStorageUri?.fsPath;
  const device = createDeviceClient(
    config.origin,
    config.issuer,
    storage ? () => deviceInstallationId(storage) : undefined,
  );
  const output = vscode.window.createOutputChannel("HooshiX");
  const log = (line: string) => output.appendLine(line);
  const projectFolders = createLocalProjectFolders();
  const secretKey = "hooshix.hub.device.v2:" + new URL(config.origin).host;
  const runnerStorage =
    !vscode.env.remoteName && context.globalStorageUri
      ? join(context.globalStorageUri.fsPath, "background-runner")
      : undefined;
  const folders = createProjectFolderStorage(
    context.secrets,
    secretKey,
    projectFolders,
    runnerStorage,
  );
  let stopped = false;
  const localWorkspaceAllowed = () =>
    !stopped && !vscode.env.remoteName && vscode.workspace.isTrusted;
  const getToken = (): string | undefined => connection.getToken();

  const jobs = createDeviceJobPolling(
    device,
    (token) => localWorkspaceAllowed() && getToken() === token,
    (token, isCurrent) =>
      createDeviceJobContext(
        token,
        isCurrent,
        projectFolders,
        workFolders.getFolder,
        log,
      ),
  );
  const workFolders = createWorkFolderControls({
    context,
    origin: config.origin,
    secretKey,
    getToken,
    jobs,
    folders,
    localWorkspaceAllowed,
    ...(runnerStorage ? { runnerStorage } : {}),
  });
  const connection: ConnectionSession = createConnectionSession({
    device,
    secrets: context.secrets,
    secretKey,
    folders,
    jobs,
    localWorkspaceAllowed,
    pairInBrowser: (signal) => pairInBrowser(config, device, signal),
    onStateChange: () => view.refresh(),
    log,
    showLog: () => output.show(true),
    info: (message) => {
      void vscode.window.showInformationMessage(message);
    },
    warn: (message) => {
      void vscode.window.showWarningMessage(message);
    },
    error: (message) => {
      void vscode.window.showErrorMessage(message);
    },
  });
  const runner = createBackgroundRunnerControls(context, {
    origin: config.origin,
    enrollment: connection.enrollRunner,
  });
  const view = createConnectionView(
    connection.getState,
    connection.getToken,
    device,
    runner.visible ? runner : undefined,
  );
  context.subscriptions.push(
    output,
    view,
    ...runner.subscriptions,
    folders.watch(connection.getToken),
    vscode.commands.registerCommand("hooshixHub.connect", connection.connect),
    vscode.commands.registerCommand(
      "hooshixHub.disconnect",
      connection.disconnect,
    ),
    registerProjectFolderCommand(
      device,
      connection,
      projectFolders,
      folders,
      localWorkspaceAllowed,
      view.refresh,
    ),
    ...workFolders.registerCommands(),
  );

  return {
    async restore() {
      if (!localWorkspaceAllowed()) return;
      await workFolders.start();
      if (localWorkspaceAllowed())
        await connection.restore(workFolders.enabled);
    },
    stop() {
      stopped = true;
      // The next VS Code session can restore the saved key.
      connection.stop();
    },
  };
}
