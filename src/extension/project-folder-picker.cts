import vscode = require("vscode");
import type { createDeviceClient } from "./device-client.cjs";

type Project = { id: string; name: string };
type Pick = vscode.QuickPickItem & { project?: Project };

export async function chooseFolderProject(
  device: PickDevice,
  token: string,
  current: () => unknown,
): Promise<Project | undefined> {
  const projects = new Map<string, Project>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    while (current()) {
      const page = await device.listFolderProjects(token, cursor);
      if (!current()) return;
      for (const project of page.projects) projects.set(project.id, project);
      if (!projects.size) {
        void vscode.window.showInformationMessage(
          "No HooshiX projects found for this account.",
        );
        return;
      }
      const items: Pick[] = Array.from(projects.values(), (project) => ({
        label: project.name,
        // Separate the fields and keep the full ID left-to-right beside an RTL name.
        description: "\u00a0\u00a0\u2066" + project.id + "\u2069",
        project,
      }));
      if (page.nextCursor)
        items.push({
          label: "$(ellipsis) Load more projects",
          alwaysShow: true,
        });
      const chosen = await vscode.window.showQuickPick(items, {
        title: "HooshiX: Select Project Folder",
        placeHolder: "Choose one of your HooshiX projects",
        matchOnDescription: true,
      });
      if (!chosen || !current()) return;
      if (chosen.project) return chosen.project;
      if (!page.nextCursor || seenCursors.has(page.nextCursor))
        throw new Error("Invalid project pagination.");
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch {
    if (current())
      void vscode.window.showWarningMessage(
        "Could not load projects for this HooshiX device. Check the hub connection and try again.",
      );
  }
}

type PickDevice = {
  listFolderProjects: ReturnType<
    typeof createDeviceClient
  >["listFolderProjects"];
};
