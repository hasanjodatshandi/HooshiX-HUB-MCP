import vscode = require("vscode");
import type { createDeviceClient } from "./device-client.cjs";
import { createProjectMemoryEditors } from "./project-memory-editor.cjs";
import { enableRunnerCommand, disableRunnerCommand } from "./background-runner-controls.cjs";

const labels = {
  disconnected: ["Disconnected", "circle-slash"],
  checking: ["Checking connection…", "sync~spin"],
  connecting: ["Waiting for browser approval…", "sync~spin"],
  connected: ["Connected", "pass"],
  retrying: ["Connection interrupted. Retrying…", "warning"],
} as const;
export type ConnectionState = keyof typeof labels;
type Project = { id: string; name: string };
type Client = Pick<
  ReturnType<typeof createDeviceClient>,
  | "listFolderProjects"
  | "listProjectMemories"
  | "getProjectMemory"
  | "updateProjectMemory"
>;
type Branch =
  | { kind: "projects"; cursor?: string }
  | { kind: "memories"; cursor?: string; project?: Project };

function treeItem(
  label: string,
  icon: string,
  command?: string,
  args?: unknown[],
) {
  const item = new vscode.TreeItem(label);
  item.iconPath = new vscode.ThemeIcon(icon);
  if (command)
    item.command = {
      command,
      title: label,
      ...(args ? { arguments: args } : {}),
    };
  return item;
}

// A stable native tree keeps panel expansion while connection status changes.
export function createConnectionView(
  getState: () => ConnectionState,
  getToken: () => string | undefined,
  client: Client,
  showRunnerControls = false,
) {
  const tree = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  const editors = createProjectMemoryEditors();
  const branches = new WeakMap<vscode.TreeItem, Branch>();
  const projects = new Map<string, Project>();
  let token = getToken();
  let selected: Project | undefined;
  let generation = 0;
  let connection = new AbortController();
  let selection = new AbortController();

  function branch(
    label: string,
    icon: string,
    id: string,
    data: Branch,
    expanded = false,
  ) {
    const item = treeItem(label, icon);
    item.id = id;
    item.collapsibleState = expanded
      ? vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.Collapsed;
    branches.set(item, data);
    return item;
  }
  const projectsPanel = branch("Projects", "project", "hooshix:projects", {
    kind: "projects",
  });
  const memoriesPanel = branch(
    "Project Memories",
    "note",
    "hooshix:memories",
    { kind: "memories" },
    true,
  );

  const reset = () => {
    generation++;
    connection.abort();
    selection.abort();
    connection = new AbortController();
    selection = new AbortController();
    token = getToken();
    selected = undefined;
    projects.clear();
    delete memoriesPanel.description;
  };
  const refresh = () => {
    if (token !== getToken()) reset();
    tree.fire(undefined);
  };
  const current = (session: string, scope: number) =>
    token === session && getToken() === session && generation === scope;

  const commands = [
    vscode.commands.registerCommand(
      "hooshixHub.refreshProjectSidebar",
      refresh,
    ),
    vscode.commands.registerCommand(
      "hooshixHub.selectSidebarProject",
      (id: string, scope: number) => {
        const project = projects.get(id);
        if (!token || !project || !current(token, scope)) return;
        selection.abort();
        selection = new AbortController();
        selected = project;
        memoriesPanel.description = selected.name;
        tree.fire(memoriesPanel);
      },
    ),
    vscode.commands.registerCommand(
      "hooshixHub.openSidebarMemory",
      async (id: string, projectId: string, scope: number) => {
        const session = token;
        const signal = selection.signal;
        if (!session || selected?.id !== projectId || !current(session, scope))
          return;
        const valid = () => current(session, scope) && !signal.aborted;
        try {
          const note = await client.getProjectMemory(
            session,
            projectId,
            id,
            signal,
          );
          if (!valid()) return;
          editors.open(
            scope + ":" + projectId + ":" + id,
            note,
            () => current(session, scope),
            (input, abort) =>
              client.updateProjectMemory(
                session,
                {
                  ...input,
                  projectId,
                  memoryId: id,
                },
                abort,
              ),
          );
        } catch {
          if (valid())
            void vscode.window.showWarningMessage(
              "Could not load this project memory.",
            );
        }
      },
    ),
  ];

  const provider: vscode.TreeDataProvider<vscode.TreeItem> = {
    onDidChangeTreeData: tree.event,
    getTreeItem(item) {
      return item;
    },
    async getChildren(item) {
      if (!item) {
        const [label, icon] = labels[getState()];
        return [
          treeItem("Status: " + label, icon),
          treeItem("Connect HooshiX", "plug", "hooshixHub.connect"),
          treeItem(
            "Disconnect HooshiX",
            "debug-disconnect",
            "hooshixHub.disconnect",
          ),
          ...(showRunnerControls ? [
            treeItem("Enable Background Runner (Preview)", "play", enableRunnerCommand),
            treeItem("Disable Background Runner (Preview)", "debug-stop", disableRunnerCommand),
          ] : []),
          projectsPanel,
          memoriesPanel,
        ];
      }
      const data = branches.get(item);
      if (!data) return [];
      const session = token;
      const scope = generation;
      if (!session || session !== getToken())
        return [treeItem("Connect HooshiX to view projects.", "info")];
      if (getState() !== "connected")
        return [treeItem("Waiting for HooshiX to connect…", "info")];
      if (data.kind === "projects") {
        try {
          const page = await client.listFolderProjects(
            session,
            data.cursor,
            connection.signal,
          );
          if (!current(session, scope)) return [];
          const rows = page.projects.map((project) => {
            const row = treeItem(project.name, "folder");
            row.id = "hooshix:project:" + project.id;
            // Isolate the LTR ID so it stays separated from names written in Persian.
            row.description = "\u00a0\u00a0\u2066" + project.id + "\u2069";
            row.command = {
              command: "hooshixHub.selectSidebarProject",
              title: project.name,
              arguments: [project.id, scope],
            };
            projects.set(project.id, project);
            return row;
          });
          if (page.nextCursor)
            rows.push(
              branch(
                "More projects",
                "ellipsis",
                "hooshix:projects:" + page.nextCursor,
                { kind: "projects", cursor: page.nextCursor },
              ),
            );
          if (rows.length === 0)
            rows.push(treeItem("No projects found.", "info"));
          if (!data.cursor)
            rows.push(
              treeItem(
                "Refresh Projects",
                "refresh",
                "hooshixHub.refreshProjectSidebar",
              ),
            );
          return rows;
        } catch {
          if (!current(session, scope)) return [];
          return [
            treeItem(
              "Could not load projects. Retry",
              "warning",
              "hooshixHub.refreshProjectSidebar",
            ),
          ];
        }
      }
      const project = selected;
      if (!project)
        return [treeItem("Select a project to view its memories.", "info")];
      if (data.project && data.project !== project) return [];
      const signal = selection.signal;
      const valid = () =>
        current(session, scope) && !signal.aborted && selected === project;
      try {
        const page = await client.listProjectMemories(
          session,
          project.id,
          data.cursor,
          signal,
        );
        if (!valid()) return [];
        const rows = page.memories.map((note) => {
          const row = treeItem(note.title, "note");
          row.id = "hooshix:memory:" + project.id + ":" + note.id;
          row.command = {
            command: "hooshixHub.openSidebarMemory",
            title: note.title,
            arguments: [note.id, project.id, scope],
          };
          return row;
        });
        if (page.nextCursor)
          rows.push(
            branch(
              "More memories",
              "ellipsis",
              "hooshix:memories:" + project.id + ":" + page.nextCursor,
              { kind: "memories", project, cursor: page.nextCursor },
            ),
          );
        return rows.length
          ? rows
          : [treeItem("No memories saved for this project.", "info")];
      } catch {
        if (!valid()) return [];
        return [
          treeItem(
            "Could not load project memories. Retry",
            "warning",
            "hooshixHub.refreshProjectSidebar",
          ),
        ];
      }
    },
  };
  const registration = vscode.window.createTreeView("hooshixSidebar.mainView", {
    treeDataProvider: provider,
  });
  // VS Code can cache child rows across collapse/expand, including an empty list.
  const expansion = registration.onDidExpandElement(({ element }) => {
    if (element === projectsPanel) tree.fire(projectsPanel);
  });
  return {
    refresh,
    dispose() {
      reset();
      editors.dispose();
      for (const command of commands) command.dispose();
      expansion.dispose();
      registration.dispose();
      tree.dispose();
    },
  };
}
