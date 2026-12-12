import vscode = require("vscode");
import { localApprovalRequired } from "./approval-policy.cjs";
import { resolveProjectMutation } from "./project-mutation-approval.cjs";
import type { ProjectDeleteRequest } from "./project-delete-job.cjs";
import type { createLocalProjectFolders } from "./project-folders.cjs";
import type {
  ProjectWritePermission,
  ProjectWriteRequest,
} from "./project-file-job.cjs";

// Keep the prompt code for the opt-in policy, but default to no local dialog.
function confirmWhenRequired(prompt: (root: string) => Promise<boolean>) {
  return localApprovalRequired() ? prompt : async () => true;
}

export async function approveProjectWrite(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: ProjectWriteRequest,
  current: () => boolean,
): Promise<ProjectWritePermission | undefined> {
  const { projectId, path, text } = request;
  const position = request.position;
  const patch = request.patch;
  const action = patch
    ? "Apply This Patch"
    : position
      ? "Insert This Text"
      : "Create This File";
  const location = position || patch ? "Existing file: " : "New file: ";
  const where =
    position?.at === "position"
      ? "line " + position.line + ", column " + position.column
      : position?.at;
  return resolveProjectMutation(
    folders,
    namespace,
    request,
    current,
    confirmWhenRequired(async (root) => {
      return (
        (await vscode.window.showWarningMessage(
          patch || position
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
              (patch?.type === "replace"
                ? "\n\nReplace exact text:\n" + patch.find
                : patch?.type === "append"
                  ? "\nAppend at: " + patch.at
                  : where
                    ? "\nInsert at: " + where
                    : "") +
              (patch?.type === "replace" && !text
                ? "\n\nWith: empty text (remove exact match)."
                : "\n\nProposed UTF-8 content:\n" + text),
          },
          action,
        )) === action
      );
    }),
  );
}

export async function approveProjectDelete(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: ProjectDeleteRequest,
  current: () => boolean,
): Promise<ProjectWritePermission | undefined> {
  const { projectId, path } = request;
  const action = "Permanently Delete This File";
  return resolveProjectMutation(
    folders,
    namespace,
    request,
    current,
    confirmWhenRequired(async (root) => {
      return (
        (await vscode.window.showWarningMessage(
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
        )) === action
      );
    }),
  );
}

export function approveProjectPath(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: import("../shared/project-path-rules.cjs").ProjectPathRequest,
  current: () => boolean,
) {
  const { projectId, folderGrantId, expiresAt, kind, path, to } = request;
  const action =
    kind === "rmdir_tree"
      ? "Permanently Delete Folder and Contents"
      : "Allow This Operation";
  return resolveProjectMutation(
    folders,
    namespace,
    { projectId, folderGrantId, expiresAt },
    current,
    confirmWhenRequired(
      async (root) =>
        (await vscode.window.showWarningMessage(
          kind === "rmdir_tree"
            ? "Permanently delete this folder and every file and subfolder inside it?"
            : "Allow this HooshiX project path operation?",
          {
            modal: true,
            detail:
              "Operation: " +
              kind +
              "\nProject: " +
              projectId +
              "\nFolder: " +
              root +
              "\nPath: " +
              path +
              (to ? "\nDestination: " + to : "") +
              (kind === "rmdir_tree"
                ? "\n\nAll contents will be removed. This bypasses Trash and cannot be undone."
                : kind === "rmdir"
                  ? "\n\nPermanently remove this empty folder."
                  : ""),
          },
          action,
        )) === action,
    ),
  );
}
