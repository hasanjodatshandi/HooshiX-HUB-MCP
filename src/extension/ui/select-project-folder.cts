import vscode = require("vscode");
import type { ConnectionSession } from "../application/connection-session.cjs";
import {
  projectNamespace,
  type ProjectFolderStorage,
} from "../infrastructure/project-folder-storage.cjs";
import type { createDeviceClient } from "../device-client.cjs";
import { chooseFolderProject } from "../project-folder-picker.cjs";
import {
  isBroadDeviceFolder,
  resolveDeviceWorkFolder,
} from "../device-work-folder.cjs";
import type { createLocalProjectFolders } from "../project-folders.cjs";

export function registerProjectFolderCommand(
  device: ReturnType<typeof createDeviceClient>,
  connection: ConnectionSession,
  projectFolders: ReturnType<typeof createLocalProjectFolders>,
  folders: ProjectFolderStorage,
  localWorkspaceAllowed: () => boolean,
  refreshProjects: () => void,
) {
  const selectingProjects = new Set<string>();
  return vscode.commands.registerCommand(
    "hooshixHub.selectProjectFolder",
    async () => {
      const token = connection.getToken();
      const selectionGeneration = connection.getGeneration();
      const selectionFolderEpoch = folders.epoch();
      const current = () =>
        token &&
        token === connection.getToken() &&
        connection.getGeneration() === selectionGeneration &&
        selectionFolderEpoch === folders.epoch() &&
        localWorkspaceAllowed();
      if (!token || !current()) {
        void vscode.window.showWarningMessage(
          "Connect HooshiX in a trusted local workspace first.",
        );
        return;
      }
      const selected = await chooseFolderProject(device, token, current);
      if (!selected || !current() || selectingProjects.has(selected.id)) return;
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
              "\nFile operations use this project's Execute grant.",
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
          refreshProjects();
          try {
            await folders.persist(token);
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
          if (current()) await folders.persist(token).catch(() => undefined);
          if (current())
            void vscode.window.showWarningMessage(
              "HooshiX could not confirm the project folder. No local grant remains active.",
            );
        }
      } finally {
        selectingProjects.delete(projectId);
      }
    },
  );
}
