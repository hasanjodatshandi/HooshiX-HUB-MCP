import vscode = require("vscode");
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createLocalBackgroundRunner } from "./background-runner-linux.cjs";

export const enableRunnerCommand = "hooshixHub.enableBackgroundRunner";
export const disableRunnerCommand = "hooshixHub.disableBackgroundRunner";

export function createBackgroundRunnerControls(context: vscode.ExtensionContext) {
  const globalStorage = context.globalStorageUri;
  // Desktop VS Code can represent its local storage with the vscode-userdata scheme.
  const localStorage = globalStorage &&
    (globalStorage.scheme === "file" || globalStorage.scheme === "vscode-userdata") &&
    !globalStorage.authority && isAbsolute(globalStorage.fsPath);
  const supported = process.platform === "linux" && !vscode.env?.remoteName &&
    (globalStorage?.scheme === "file" || (vscode.UIKind !== undefined && vscode.env?.uiKind === vscode.UIKind.Desktop)) &&
    localStorage;
  const manager = supported ? createLocalBackgroundRunner({
    unitDir: join(homedir(), ".config", "systemd", "user"),
    storage: join(globalStorage.fsPath, "background-preview"),
    bundledWorker: join(__dirname, "background-runner-agent.cjs"),
  }) : undefined;
  let pending = false;
  const change = async (enable: boolean) => {
    if (!manager || (enable && !vscode.workspace.isTrusted)) {
      void vscode.window.showInformationMessage("Background Runner preview requires a trusted local Linux window.");
      return;
    }
    if (pending) return;
    pending = true;
    try {
      if (enable) {
        const agreed = await vscode.window.showWarningMessage(
          "Install and start the HooshiX preview as a local user service? It starts after login and currently runs only fixed local preview jobs.",
          { modal: true }, "Install and Enable",
        );
        if (agreed !== "Install and Enable") return;
        const chosen = await vscode.window.showOpenDialog({
          canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
          openLabel: "Select the local Node 24+ executable",
        });
        if (!chosen?.[0] || chosen[0].scheme !== "file" || !vscode.workspace.isTrusted) return;
        const state = await manager.enable(chosen[0].fsPath);
        void vscode.window.showInformationMessage(state === "running"
          ? "HooshiX Background Runner preview is running."
          : "HooshiX could not confirm that the runner is running.");
      } else {
        const state = await manager.disable();
        void vscode.window.showInformationMessage(state === "stopped" || state === "not_installed"
          ? "HooshiX Background Runner preview is disabled."
          : state === "draining"
            ? "New jobs are paused. Current preview jobs will finish before the runner exits."
            : "HooshiX could not confirm that the runner stopped.");
      }
    } catch {
      void vscode.window.showWarningMessage("HooshiX could not change the local Background Runner preview.");
    } finally {
      pending = false;
    }
  };

  return {
    visible: Boolean(manager),
    subscriptions: [
      vscode.commands.registerCommand(enableRunnerCommand, () => change(true)),
      vscode.commands.registerCommand(disableRunnerCommand, () => change(false)),
    ],
  };
}
