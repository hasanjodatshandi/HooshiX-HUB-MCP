import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { createHub } from "../hub.js";
import { createDocumentedTools, type ExecuteTool } from "./help.js";
import {
  isProjectPlanningMode,
  toolPolicy,
  type ProjectWorkflowMode,
  type ToolAudience,
} from "../tool-policy.js";
import {
  projectFindFilesTool,
  projectSearchCodeTool,
  projectTreeTool,
} from "./files/project-discovery.js";
import { deviceStatusTool } from "./device-status.js";
import { readFileTool } from "./files/read-file.js";
import {
  fileTransferTool,
  uploadedFileWriteTool,
} from "./files/write-file-transfer-tool.js";
import type { FileTransfers } from "./files/file-transfers.js";
import { terminalTool } from "./terminal.js";
import { listFilesTool } from "./files/list-files.js";
import { deleteFileTool } from "./files/delete-file.js";
import { editFileTool } from "./files/edit-file.js";
import { writeFileTool } from "./files/write-file.js";
import {
  projectListFilesTool,
  projectEditFileTool,
} from "./files/project-file-tools.js";
import { projectDeleteFileTool } from "./files/project-delete-file.js";
import { projectReadFileTool } from "./files/project-read-file.js";
import { projectReadFilesTool } from "./files/project-read-files.js";
import { projectPathTools } from "./files/project-path-tools.js";
import { projectPatchTools } from "./files/project-patch-tools.js";
import { projectWriteFileTool } from "./files/project-write-file.js";
import { backgroundJobsToolset } from "./background-jobs.js";
import type { ProjectServices } from "../projects/application/services.js";
import { projectCreateTool } from "./projects/project-create.js";
import { projectContextTool } from "./projects/project-context.js";
import {
  projectArchiveTool,
  projectDeleteTool,
} from "./projects/project-lifecycle.js";
import { projectListTool } from "./projects/project-list.js";
import { projectOverviewTool } from "./projects/project-overview.js";
import { projectSearchTool } from "./projects/project-search.js";
import { taskListTool } from "./projects/task-list.js";
import { taskArchiveTool } from "./projects/task-archive.js";
import { checkpointListTool } from "./projects/checkpoint-list.js";
import { taskUpsertTool } from "./projects/task-upsert.js";
import {
  projectMemoryGetTool,
  projectMemoryListTool,
  projectMemoryCreateTool,
  projectMemoryUpdateTool,
  projectMemoryDeleteTool,
} from "./projects/project-memory.js";
import { projectRenameTool } from "./projects/project-rename.js";
import { checkpointSaveTool } from "./projects/checkpoint-save.js";

export type ToolServices = {
  fileTransfers?: FileTransfers;
  projects?: ProjectServices;
  hub?: Pick<
    ReturnType<typeof createHub>,
    | "localOrigin"
    | "statusCredential"
    | "readDeviceFile"
    | "writeDeviceFile"
    | "writeTransferredDeviceFile"
    | "editDeviceFile"
    | "deleteDeviceFile"
    | "listDeviceFiles"
    | "runTerminal"
    | "submitBackgroundJob"
    | "submitBackgroundCommand"
    | "backgroundJobResult"
    | "readyBackgroundJobs"
    | "runnerJobs"
    | "projectScopedFiles"
    | "writeProjectFile"
    | "readProjectFile"
    | "readProjectFiles"
    | "previewProjectPatch"
    | "applyProjectPatch"
    | "listProjectFiles"
    | "discoverProjectFiles"
    | "editProjectFile"
    | "deleteProjectFile"
    | "projectPathEnabled"
    | "runProjectPathOperation"
  > & {
    listDevices?: ReturnType<typeof createHub>["listDevices"];
    resolveDeviceBindingId?: ReturnType<
      typeof createHub
    >["resolveDeviceBindingId"];
    cancelBackgroundJob?(
      account: string,
      jobId: string,
    ): { status: "cancelled" | "cancelling" | "finished" } | undefined;
  };
};

export type ToolContext = {
  subject: string;
  scopes?: readonly string[];
  projectWorkflowMode?: ProjectWorkflowMode;
  services: ToolServices;
};

export type McpTool = {
  audience: ToolAudience;
  scope?: string;
  register(server: Pick<McpServer, "registerTool">, context: ToolContext): void;
};

// Only tools explicitly listed here can be registered.
const tools: readonly McpTool[] = [
  taskListTool,
  taskArchiveTool,
  checkpointListTool,
  deviceStatusTool,
  readFileTool,
  writeFileTool,
  fileTransferTool,
  uploadedFileWriteTool,
  editFileTool,
  deleteFileTool,
  listFilesTool,
  terminalTool,
  backgroundJobsToolset,
  projectWriteFileTool,
  projectReadFileTool,
  projectReadFilesTool,
  projectPatchTools,
  projectPathTools,
  projectListFilesTool,
  projectFindFilesTool,
  projectSearchCodeTool,
  projectTreeTool,
  projectEditFileTool,
  projectDeleteFileTool,
  projectCreateTool,
  projectContextTool,
  projectListTool,
  projectOverviewTool,
  projectSearchTool,
  projectArchiveTool,
  projectDeleteTool,
  taskUpsertTool,
  checkpointSaveTool,
  projectRenameTool,
  projectMemoryGetTool,
  projectMemoryListTool,
  projectMemoryCreateTool,
  projectMemoryUpdateTool,
  projectMemoryDeleteTool,
];

// New tools are not automatically allowed in a project planning or design session.
const planningTools = new Set<McpTool>([
  taskListTool,
  taskArchiveTool,
  checkpointListTool,
  deviceStatusTool,
  readFileTool,
  listFilesTool,
  projectCreateTool,
  projectContextTool,
  projectListTool,
  projectOverviewTool,
  projectSearchTool,
  projectArchiveTool,
  projectDeleteTool,
  taskUpsertTool,
  checkpointSaveTool,
  projectRenameTool,
  projectMemoryGetTool,
  projectMemoryListTool,
  projectMemoryCreateTool,
  projectMemoryUpdateTool,
  projectMemoryDeleteTool,
]);

export function registerMcpTools(
  server: McpServer,
  context: ToolContext,
  execute?: ExecuteTool,
) {
  const mode = context.projectWorkflowMode;
  const guide = createDocumentedTools(server, execute);
  for (const tool of tools) {
    // When project bindings are enabled, generic device file tools cannot bypass them.
    if (
      context.services.hub?.projectScopedFiles &&
      tool !== projectWriteFileTool &&
      tool !== projectReadFileTool &&
      tool !== projectReadFilesTool &&
      tool !== projectPatchTools &&
      tool !== projectPathTools &&
      tool !== projectListFilesTool &&
      tool !== projectFindFilesTool &&
      tool !== projectSearchCodeTool &&
      tool !== projectTreeTool &&
      tool !== projectEditFileTool &&
      tool !== projectDeleteFileTool &&
      tool !== terminalTool &&
      !(tool === backgroundJobsToolset && context.services.hub?.runnerJobs) &&
      (!planningTools.has(tool) ||
        tool === readFileTool ||
        tool === listFilesTool)
    )
      continue;
    if (
      mode !== undefined &&
      (!isProjectPlanningMode(mode) || !planningTools.has(tool))
    )
      continue;
    if (
      (!tool.scope || context.scopes?.includes(tool.scope)) &&
      toolPolicy(tool.audience, context).kind === "allow"
    ) {
      tool.register(guide.registrar, context);
    }
  }
  if (toolPolicy("authenticated", context).kind === "allow") guide.addHelp();
}
