import vscode = require("vscode");
import type { ProjectDeleteRequest } from "./project-delete-job.cjs";
import type { createLocalProjectFolders } from "./project-folders.cjs";
import type {
  ProjectWritePermission,
  ProjectWriteRequest,
} from "./project-file-job.cjs";

export async function approveProjectWrite(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: ProjectWriteRequest,
  current: () => boolean,
): Promise<ProjectWritePermission | undefined> {
  const { projectId, folderGrantId, expiresAt, path, text } = request;
  const canWrite = () =>
    current() &&
    Date.now() < expiresAt &&
    folders.canExecute(namespace, projectId, folderGrantId);
  if (!canWrite()) return undefined;
  const root = await folders.resolve(namespace, projectId, folderGrantId);
  if (!root || !canWrite()) return undefined;
  const position = request.position;
  const action = position ? "Insert This Text" : "Create This File";
  const location = !position ? "New file: " : "Existing file: ";
  const where =
    position?.at === "position"
      ? "line " + position.line + ", column " + position.column
      : position?.at;
  const approved = await vscode.window.showWarningMessage(
    position
      ? "Allow this one HooshiX project edit?"
      : "Allow this one HooshiX project file creation?",
    {
      modal: true,
      detail:
        "Project: " +
        projectId +
        "\nFolder: " +
        root +
        "\n" +
        location +
        path +
        (where ? "\nInsert at: " + where : "") +
        "\n\nProposed UTF-8 content:\n" +
        text,
    },
    action,
  );
  if (
    approved !== action ||
    !canWrite() ||
    (await folders.resolve(namespace, projectId, folderGrantId)) !== root
  )
    return undefined;
  return { root, canWrite };
}

export async function approveProjectDelete(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: ProjectDeleteRequest,
  current: () => boolean,
): Promise<ProjectWritePermission | undefined> {
  const { projectId, folderGrantId, expiresAt, path } = request;
  const canWrite = () =>
    current() &&
    Date.now() < expiresAt &&
    folders.canExecute(namespace, projectId, folderGrantId);
  if (!canWrite()) return undefined;
  const root = await folders.resolve(namespace, projectId, folderGrantId);
  if (!root || !canWrite()) return undefined;
  const action = "Permanently Delete This File";
  const approved = await vscode.window.showWarningMessage(
    "Permanently delete this one HooshiX project file?",
    {
      modal: true,
      detail:
        "Project: " +
        projectId +
        "\nFolder: " +
        root +
        "\nFile: " +
        path +
        "\n\nThis bypasses the trash and cannot be undone.",
    },
    action,
  );
  if (
    approved !== action ||
    !canWrite() ||
    (await folders.resolve(namespace, projectId, folderGrantId)) !== root
  )
    return undefined;
  return { root, canWrite };
}
