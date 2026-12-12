import vscode = require("vscode");
import {
  approveProjectDelete,
  approveProjectPath,
  approveProjectWrite,
} from "../project-execute-ui.cjs";
import type { DeviceJobContext } from "../device-job-handlers.cjs";
import { projectNamespace } from "../infrastructure/project-folder-storage.cjs";
import type { createLocalProjectFolders } from "../project-folders.cjs";
import type { ProjectWriteRequest } from "../project-file-job.cjs";

export function createDeviceJobContext(
  token: string,
  isCurrent: () => boolean,
  projectFolders: ReturnType<typeof createLocalProjectFolders>,
  workFolder: () => string | undefined,
  log: (line: string) => void,
): DeviceJobContext {
  const namespace = projectNamespace(token);
  const folder = workFolder();
  return {
    workFolder: folder,
    canWrite: () => isCurrent() && workFolder() === folder,
    hasUnsavedChanges: (path) =>
      vscode.workspace.textDocuments.some(
        (doc) =>
          doc.uri.scheme === "file" && doc.uri.fsPath === path && doc.isDirty,
      ),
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
      request: import("../project-delete-job.cjs").ProjectDeleteRequest,
    ) =>
      approveProjectDelete(projectFolders, namespace, request, () =>
        isCurrent(),
      ),
    approveProjectWrite: (request: ProjectWriteRequest) =>
      approveProjectWrite(projectFolders, namespace, request, () =>
        isCurrent(),
      ),
    approveProjectPath: (
      request: import("../../shared/project-path-rules.cjs").ProjectPathRequest,
    ) => approveProjectPath(projectFolders, namespace, request, isCurrent),
    requestSudoPassword: async () =>
      await vscode.window.showInputBox({
        title: "sudo password",
        prompt: "Enter the sudo password. It stays in this VS Code window.",
        password: true,
        ignoreFocusOut: true,
      }),
    log,
  };
}
