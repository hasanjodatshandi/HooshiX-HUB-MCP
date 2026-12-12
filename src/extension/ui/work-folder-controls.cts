import vscode = require("vscode");
import {
  isBroadDeviceFolder,
  resolveDeviceWorkFolder,
  type DeviceWorkFolderChoice,
} from "../device-work-folder.cjs";
import type { DeviceJobPolling } from "../application/job-polling.cjs";
import type { ProjectFolderStorage } from "../infrastructure/project-folder-storage.cjs";

export function createWorkFolderControls({
  context,
  origin,
  secretKey,
  getToken,
  jobs,
  folders,
  localWorkspaceAllowed,
  runnerStorage,
}: {
  context: vscode.ExtensionContext;
  origin: string;
  secretKey: string;
  getToken: () => string | undefined;
  jobs: DeviceJobPolling;
  folders: ProjectFolderStorage;
  localWorkspaceAllowed: () => boolean;
  runnerStorage?: string;
}) {
  const workFolderSetting = "hooshix.device.workFolder:" + origin;
  const { secrets } = context;
  let workFolder: string | undefined;
  let folderRevision = 0;
  let publishedRoot: string | undefined;
  const localFolders = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .filter(({ uri }) => uri.scheme === "file")
      .map(({ uri }) => uri.fsPath);
  const choice = () =>
    context.workspaceState?.get<DeviceWorkFolderChoice>(workFolderSetting);
  async function refreshWorkFolder() {
    const revision = ++folderRevision;
    jobs.stop();
    workFolder = undefined;
    const root = localWorkspaceAllowed()
      ? await resolveDeviceWorkFolder(choice(), localFolders())
      : undefined;
    if (revision !== folderRevision || !localWorkspaceAllowed()) return;
    workFolder = root;
    if (
      runnerStorage &&
      publishedRoot !== undefined &&
      root !== publishedRoot
    ) {
      publishedRoot = undefined;
      await folders.clearRunnerWorkFolder();
    }
    // Disabling local tools must stop every handler, including the terminal.
    const token = getToken();
    if (token && choice()?.mode !== "disabled") jobs.start(token);
  }

  return {
    getFolder: () => workFolder,
    enabled: () => choice()?.mode !== "disabled",
    async start() {
      if (!localWorkspaceAllowed()) return;
      if (vscode.workspace.onDidChangeWorkspaceFolders)
        context.subscriptions.push(
          vscode.workspace.onDidChangeWorkspaceFolders(
            () => void refreshWorkFolder(),
          ),
        );
      await refreshWorkFolder();
    },
    registerCommands() {
      return [
        vscode.commands.registerCommand(
          "hooshixHub.setWorkFolder",
          async () => {
            if (!localWorkspaceAllowed()) return;
            const selected = await vscode.window.showQuickPick(
              [
                { label: "Use Current Workspace", mode: "workspace" as const },
                { label: "Choose Another Folder", mode: "custom" as const },
              ],
              {
                placeHolder:
                  "Choose the working folder for HooshiX local tools",
              },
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
            const token = getToken();
            if (
              runnerStorage &&
              token &&
              workFolder === root &&
              localWorkspaceAllowed()
            ) {
              try {
                await folders.setRunnerWorkFolder(token, root);
                publishedRoot = root;
              } catch {
                void vscode.window.showWarningMessage(
                  "Working folder is available in VS Code. Runner could not save its folder grant.",
                );
              }
            }
          },
        ),
        vscode.commands.registerCommand(
          "hooshixHub.disableLocalTools",
          async () => {
            ++folderRevision;
            const token =
              getToken() ??
              (await Promise.resolve(secrets.get(secretKey)).catch(
                () => undefined,
              ));
            folders.invalidate();
            workFolder = undefined;
            jobs.stop();
            if (token) {
              await folders.forget(token).catch(() => {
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
      ];
    },
  };
}
