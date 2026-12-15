import vscode = require("vscode");
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { saveNodeProjectApproval } from "./background-runner-project-grant.cjs";
import { saveRunnerCredential } from "./background-runner-credential.cjs";
import { createWindowsBackgroundRunner } from "./background-runner-windows.cjs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  createLocalBackgroundRunner,
  createProfileBackgroundRunner,
} from "./background-runner-linux.cjs";
import { installBundledRunnerNode } from "./background-runner-node.cjs";

export const toggleRunnerCommand = "hooshixHub.toggleBackgroundRunner";
type PairingSource = {
  origin: string;
  enrollment: (waiting: () => void) => Promise<string>;
};
type Observation = {
  enabled: boolean;
  state:
    | "running"
    | "stopped"
    | "draining"
    | "unconfirmed"
    | "conflict"
    | "hub_auth_rejected";
};
export type RunnerViewState = {
  label: string;
  icon: string;
  action?: "enable" | "disable";
};
export function describeRunner(observed: Observation): RunnerViewState {
  if (observed.state === "running")
    return { label: "Running", icon: "pass", action: "disable" };
  if (observed.state === "draining")
    return { label: "Finishing current jobs…", icon: "sync~spin" };
  if (observed.state === "conflict")
    return { label: "Service configuration mismatch", icon: "warning" };
  if (observed.state === "hub_auth_rejected")
    return {
      label: "Hub rejected Runner credentials",
      icon: "warning",
      action: "disable",
    };
  if (observed.state === "unconfirmed")
    return {
      label: "Status unavailable",
      icon: "warning",
      ...(observed.enabled ? { action: "disable" as const } : {}),
    };
  return observed.enabled
    ? { label: "Enabled, not running", icon: "warning", action: "disable" }
    : { label: "Disabled", icon: "circle-slash", action: "enable" };
}

export function createBackgroundRunnerControls(
  context: vscode.ExtensionContext,
  source?: PairingSource,
) {
  const globalStorage = context.globalStorageUri;
  // Desktop VS Code can represent its local storage with the vscode-userdata scheme.
  const localStorage =
    globalStorage &&
    (globalStorage.scheme === "file" ||
      globalStorage.scheme === "vscode-userdata") &&
    !globalStorage.authority &&
    isAbsolute(globalStorage.fsPath);
  const supported =
    (process.platform === "linux" || process.platform === "win32") &&
    !vscode.env?.remoteName &&
    (globalStorage?.scheme === "file" ||
      (vscode.UIKind !== undefined &&
        vscode.env?.uiKind === vscode.UIKind.Desktop)) &&
    localStorage;
  const storage = globalStorage
    ? join(
        globalStorage.fsPath,
        source ? "background-runner" : "background-preview",
      )
    : "";
  const bundledWorker = join(
    __dirname,
    source ? "background-runner-service.cjs" : "background-runner-agent.cjs",
  );
  const manager =
    supported && process.platform === "linux"
      ? (source ? createProfileBackgroundRunner : createLocalBackgroundRunner)({
          unitDir: join(homedir(), ".config", "systemd", "user"),
          storage,
          bundledWorker,
          ...(source
            ? {
                withHubSync: true,
              }
            : {}),
        })
      : supported &&
          source &&
          process.platform === "win32" &&
          process.env.SystemRoot
        ? createWindowsBackgroundRunner({
            storage,
            bundledWorker,
            windowsDir: process.env.SystemRoot,
          })
        : undefined;
  const events = new vscode.EventEmitter<void>();
  let snapshot: RunnerViewState = { label: "Checking…", icon: "sync~spin" };
  let busy = false;
  let disposed = false;
  let revision = 0;
  let inspection = false;
  function show(next: RunnerViewState) {
    if (
      disposed ||
      (next.label === snapshot.label &&
        next.icon === snapshot.icon &&
        next.action === snapshot.action)
    )
      return;
    snapshot = next;
    events.fire();
  }
  async function refresh() {
    if (!manager || busy || disposed || inspection) return;
    const at = revision;
    inspection = true;
    try {
      const current = await manager.inspect();
      if (revision === at && !busy) {
        show(describeRunner(current));
        if (
          current.enabled &&
          current.state === "stopped" &&
          "recover" in manager
        )
          await manager.recover().catch(() => undefined);
      }
    } catch {
      if (revision === at && !busy)
        show({ label: "Status unavailable", icon: "warning" });
    } finally {
      inspection = false;
    }
  }
  async function toggle() {
    if (!manager || busy || !snapshot.action) return;
    const enable = snapshot.action === "enable";
    if (enable && !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage(
        "Background Runner requires a trusted local Linux or Windows window.",
      );
      return;
    }
    busy = true;
    revision++;
    show({ label: enable ? "Starting…" : "Disabling…", icon: "sync~spin" });
    let step = enable ? "connecting Runner to the Hub" : "stopping the service";
    try {
      if (enable) {
        const credential = await source?.enrollment(() =>
          show({ label: "Waiting for Hub connection…", icon: "sync~spin" }),
        );
        if (!vscode.workspace.isTrusted || disposed) return;
        show({ label: "Starting…", icon: "sync~spin" });
        step = "preparing the bundled runtime";
        const node =
          (await manager.installedNode()) ??
          (await installBundledRunnerNode(storage));
        if (source && credential) {
          step = "saving Runner credentials";
          await mkdir(storage, { recursive: true, mode: 0o700 });
          await saveRunnerCredential(
            join(storage, "runner-credential.json"),
            credential,
            source.origin,
          );
        }
        step = "starting the local service";
        const result = await manager.enable(node);
        if (result !== "running")
          void vscode.window.showWarningMessage(
            "HooshiX could not confirm that the runner is running.",
          );
      } else {
        await manager.disable();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (
        message === "hub_connection_required" ||
        message === "hub_enrollment_http_401"
      ) {
        void vscode.window.showWarningMessage(
          "Connect HooshiX again before enabling Background Runner.",
        );
      } else if (message === "hub_connection_not_ready") {
        void vscode.window.showWarningMessage(
          "HooshiX is still reconnecting. Enable Background Runner after Status shows Connected.",
        );
      } else {
        // Report short diagnostics only, never raw request details or paths.
        const code = /^[a-z][a-z0-9_]{2,60}(?::[a-z][a-z0-9-]{1,35})?$/.test(
          message,
        )
          ? " (" + message + ")"
          : "";
        void vscode.window.showWarningMessage(
          "HooshiX Background Runner failed while " + step + code + ".",
        );
      }
    } finally {
      busy = false;
      await refresh();
    }
  }

  const timer =
    manager &&
    setInterval(() => {
      void refresh();
    }, 6000);
  void refresh();
  return {
    acceptsProjectBuild: Boolean(
      manager &&
        source &&
        (process.platform === "linux" ||
          (process.platform === "win32" &&
            existsSync(
              join(
                __dirname,
                "windows-build-v1",
                "hooshix-host-node-build.exe",
              ),
            ))),
    ),
    async approveProjectBuild(
      projectId: string,
      folderGrantId: string,
      root: string,
      current: () => boolean,
    ) {
      if (!manager || !source || !current() || !vscode.workspace.isTrusted)
        return false;
      try {
        if (process.platform === "win32") {
          if (
            !existsSync(
              join(storage, "windows-build-v1", "hooshix-host-node-build.exe"),
            )
          )
            return false;
          const { saveWindowsBuildApproval } = await import(
            "./background-runner-windows-node-profile.cjs"
          );
          return await saveWindowsBuildApproval(
            storage,
            { projectId, folderGrantId },
            root,
            source.origin,
            () => current() && vscode.workspace.isTrusted,
          );
        }
        if (process.platform !== "linux") return false;
        return await saveNodeProjectApproval(
          storage,
          { projectId, folderGrantId },
          root,
          join(context.extensionUri.fsPath, "dev-tools"),
          source.origin,
          () => current() && vscode.workspace.isTrusted,
          "direct-linux-v1",
        );
      } catch {
        return false;
      }
    },
    visible: Boolean(manager),
    getState: () => snapshot,
    onDidChange: events.event,
    subscriptions: [
      vscode.commands.registerCommand(toggleRunnerCommand, toggle),
      {
        dispose() {
          disposed = true;
          if (timer) clearInterval(timer);
          events.dispose();
        },
      },
    ],
  };
}
