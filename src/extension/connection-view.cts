import { randomUUID } from "node:crypto";
import type { ConnectionState } from "./application/connection-session.cjs";
import vscode = require("vscode");
import type { createDeviceClient } from "./device-client.cjs";
import { createProjectMemoryEditors } from "./project-memory-editor.cjs";
import {
  toggleRunnerCommand,
  type RunnerViewState,
} from "./background-runner-controls.cjs";

const labels = {
  disconnected: ["Disconnected", "circle-slash"],
  checking: ["Checking connection…", "sync~spin"],
  connecting: ["Waiting for browser approval…", "sync~spin"],
  connected: ["Connected", "pass"],
  retrying: ["Connection interrupted. Retrying…", "warning"],
} as const;
export type { ConnectionState } from "./application/connection-session.cjs";
type Project = { id: string; name: string };
type Client = Pick<
  ReturnType<typeof createDeviceClient>,
  | "listFolderProjects"
  | "listProjectMemories"
  | "getProjectMemory"
  | "updateProjectMemory"
> &
  Partial<Pick<ReturnType<typeof createDeviceClient>, "sidebarAction">>;
type Branch =
  | { kind: "projects"; cursor?: string }
  | { kind: "jobs"; source: "runner" | "device"; cursor?: string }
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
  runner?: { getState(): RunnerViewState; onDidChange: vscode.Event<void> },
) {
  const tree = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  const editors = createProjectMemoryEditors();
  const branches = new WeakMap<vscode.TreeItem, Branch>();
  const projects = new Map<string, Project>();
  const targets = new WeakMap<
    vscode.TreeItem,
    | { project: Project; scope: number; memoryId?: string }
    | { jobId: string; scope: number; source: "runner" | "device" }
  >();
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

  const jobPanels = [
    branch("Runner Jobs", "server-process", "hooshix:runner-jobs", {
      kind: "jobs",
      source: "runner",
    }),
    branch("Background Jobs", "history", "hooshix:background-jobs", {
      kind: "jobs",
      source: "device",
    }),
  ];
  if (client.sidebarAction) {
    projectsPanel.contextValue = "hooshixProjects";
    memoriesPanel.contextValue = "hooshixMemories";
    for (const panel of jobPanels) panel.contextValue = "hooshixJobs";
  }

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
  const runnerUpdates = runner?.onDidChange(() => tree.fire(undefined));
  const runnerRows = () => {
    if (!runner) return [];
    const state = runner.getState();
    const status = treeItem("Background Runner: " + state.label, state.icon);
    status.id = "hooshix:runner:status";
    const toggle = treeItem(
      "Background Runner",
      state.action === "disable"
        ? "pass-filled"
        : state.action === "enable"
          ? "circle-outline"
          : state.icon,
      state.action ? toggleRunnerCommand : undefined,
    );
    toggle.id = "hooshix:runner:toggle";
    if (state.action)
      toggle.description =
        state.action === "disable" ? "On · Disable" : "Off · Enable";
    toggle.tooltip =
      "Start or stop the local background service. It starts after login and only accepts built-in operations from your paired hub.";
    return [status, toggle];
  };
  const current = (session: string, scope: number) =>
    token === session && getToken() === session && generation === scope;

  const actions = client.sidebarAction;
  function sidebarCommand(
    name: string,
    run: (
      send: (body: object) => Promise<boolean>,
      item?: vscode.TreeItem,
    ) => Promise<void>,
  ) {
    return vscode.commands.registerCommand(
      "hooshixHub." + name,
      async (item?: vscode.TreeItem) => {
        const session = token;
        const scope = generation;
        if (!session || !actions || getState() !== "connected") return;
        const target = item && targets.get(item);
        if (target && target.scope !== scope) return;
        try {
          await run(async (body) => {
            if (!current(session, scope)) return false;
            await actions(session, body, connection.signal);
            if (!current(session, scope)) return false;
            tree.fire(undefined);
            return true;
          }, item);
        } catch {
          if (current(session, scope))
            void vscode.window.showErrorMessage(
              "HooshiX could not complete the action. Refresh and check its current state.",
            );
        }
      },
    );
  }
  async function confirm(message: string, button: string) {
    return (
      (await vscode.window.showWarningMessage(
        message,
        { modal: true },
        button,
      )) === button
    );
  }
  const actionCommands = [
    sidebarCommand("createSidebarProject", async (send) => {
      const name = (
        await vscode.window.showInputBox({ prompt: "Project name" })
      )?.trim();
      if (!name) return;
      const goal = (
        await vscode.window.showInputBox({ prompt: "Project goal" })
      )?.trim();
      if (goal === undefined) return;
      const created = await send({
        action: "create_project",
        name,
        goal: goal || name,
        requestId: randomUUID(),
      });
      if (created)
        void vscode.window.showInformationMessage(
          "Project created. Use HooshiX: Select Project Folder to link it to this device.",
        );
    }),
    sidebarCommand("renameSidebarProject", async (send, item) => {
      const target = item && targets.get(item);
      if (!target || !("project" in target)) return;
      const name = (
        await vscode.window.showInputBox({
          prompt: "New project name",
          value: target.project.name,
        })
      )?.trim();
      if (!name || name === target.project.name) return;
      const sent = await send({
        action: "rename_project",
        projectId: target.project.id,
        name,
        requestId: randomUUID(),
      });
      if (!sent) return;
      if (selected === target.project) {
        selected = { ...selected, name };
        memoriesPanel.description = name;
        tree.fire(memoriesPanel);
      }
    }),
    sidebarCommand("deleteSidebarProject", async (send, item) => {
      const target = item && targets.get(item);
      if (!target || !("project" in target)) return;
      const { project } = target;
      if (
        !(await confirm(
          `Permanently delete "${project.name}" and its records from the hub? Local files stay in place.`,
          "Delete Project",
        ))
      )
        return;
      const sent = await send({
        action: "delete_project",
        projectId: project.id,
        name: project.name,
        archiveRequestId: randomUUID(),
        requestId: randomUUID(),
      });
      if (!sent) return;
      if (selected?.id === project.id) {
        selection.abort();
        selected = undefined;
        delete memoriesPanel.description;
        tree.fire(memoriesPanel);
      }
    }),
    sidebarCommand("createSidebarMemory", async (send) => {
      const project = selected;
      if (!project) {
        void vscode.window.showInformationMessage("Select a project first.");
        return;
      }
      const title = (
        await vscode.window.showInputBox({ prompt: "Memory title" })
      )?.trim();
      if (!title) return;
      const content = await vscode.window.showInputBox({
        prompt: "Memory content",
      });
      if (!content?.trim() || selected !== project) return;
      await send({
        action: "create_memory",
        projectId: project.id,
        title,
        content,
        requestId: randomUUID(),
      });
    }),
    sidebarCommand("deleteSidebarMemory", async (send, item) => {
      const target = item && targets.get(item);
      if (!target || !("project" in target) || !target.memoryId) return;
      if (
        !(await confirm(
          "Permanently delete this project memory?",
          "Delete Memory",
        ))
      )
        return;
      await send({
        action: "delete_memory",
        projectId: target.project.id,
        memoryId: target.memoryId,
        requestId: randomUUID(),
      });
    }),
    sidebarCommand("deleteSidebarJob", async (send, item) => {
      const target = item && targets.get(item);
      if (!target || !("jobId" in target)) return;
      if (
        !(await confirm(
          "Delete this finished job and its saved output?",
          "Delete Job",
        ))
      )
        return;
      await send({
        action: "delete_job",
        source: target.source,
        jobId: target.jobId,
      });
    }),
  ];

  const commands = [
    ...actionCommands,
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
          ...runnerRows(),
          projectsPanel,
          memoriesPanel,
          ...(actions ? jobPanels : []),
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
      if (data.kind === "jobs") {
        if (!actions) return [];
        try {
          const page = await actions(
            session,
            {
              action: "list_jobs",
              source: data.source,
              ...(data.cursor ? { beforeJobId: data.cursor } : {}),
            },
            connection.signal,
          );
          if (!current(session, scope)) return [];
          if (!Array.isArray(page.jobs))
            return [treeItem("No jobs found.", "info")];
          const rows = page.jobs.flatMap((job: unknown) => {
            if (
              !job ||
              typeof job !== "object" ||
              !("jobId" in job) ||
              typeof job.jobId !== "string" ||
              !("operation" in job) ||
              typeof job.operation !== "string" ||
              !("status" in job) ||
              typeof job.status !== "string"
            )
              return [];
            const row = treeItem(job.operation, "tasklist");
            row.id = "hooshix:job:" + data.source + ":" + job.jobId;
            row.description = job.status + " · " + job.jobId;
            if (
              ["complete", "failed", "cancelled", "interrupted"].includes(
                job.status,
              )
            )
              row.contextValue = "hooshixFinishedJob";
            targets.set(row, { jobId: job.jobId, scope, source: data.source });
            return [row];
          });
          if (typeof page.nextBeforeJobId === "string")
            rows.push(
              branch(
                "More jobs",
                "ellipsis",
                "hooshix:jobs:" + data.source + ":" + page.nextBeforeJobId,
                {
                  kind: "jobs",
                  source: data.source,
                  cursor: page.nextBeforeJobId,
                },
              ),
            );
          return rows.length ? rows : [treeItem("No jobs found.", "info")];
        } catch {
          return current(session, scope)
            ? [
                treeItem(
                  "Could not load jobs. Retry",
                  "warning",
                  "hooshixHub.refreshProjectSidebar",
                ),
              ]
            : [];
        }
      }
      if (data.kind === "projects") {
        try {
          const page = await client.listFolderProjects(
            session,
            data.cursor,
            connection.signal,
            "device",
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
            if (actions) {
              row.contextValue = "hooshixProject";
              targets.set(row, { project, scope });
            }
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
            rows.push(treeItem("No projects on this device.", "info"));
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
          if (actions) {
            row.contextValue = "hooshixMemory";
            targets.set(row, { project, memoryId: note.id, scope });
          }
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
      runnerUpdates?.dispose();
      registration.dispose();
      tree.dispose();
    },
  };
}
