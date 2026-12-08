import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { createHub } from "../hub.js";
import { toolPolicy, type ToolAudience } from "../tool-policy.js";
import { deviceStatusTool } from "./device-status.js";
import { readFileTool } from "./files/read-file.js";
import { fileTransferTool, uploadedFileWriteTool } from "./files/write-file-transfer-tool.js";
import type { FileTransfers } from "./files/file-transfers.js";
import { terminalTool } from "./terminal.js";
import { listFilesTool } from "./files/list-files.js";
import { deleteFileTool } from "./files/delete-file.js";
import { editFileTool } from "./files/edit-file.js";
import { writeFileTool } from "./files/write-file.js";
import { backgroundJobsToolset } from "./background-jobs.js";
import type { openProjectStore } from "../project-store.js";
import { projectCreateTool } from "./projects/project-create.js";
import { projectContextTool } from "./projects/project-context.js";
import { projectListTool } from "./projects/project-list.js";
import { taskUpsertTool } from "./projects/task-upsert.js";
import { checkpointSaveTool } from "./projects/checkpoint-save.js";

export type ToolServices = {
  fileTransfers?: FileTransfers;
  projects?: ReturnType<typeof openProjectStore>;
  hub?: Pick<ReturnType<typeof createHub>, "localOrigin" | "statusCredential" | "readDeviceFile" | "writeDeviceFile" | "writeTransferredDeviceFile" | "editDeviceFile" | "deleteDeviceFile" | "listDeviceFiles" | "runTerminal" | "submitBackgroundJob" | "backgroundJobResult" | "readyBackgroundJobs">;
};

export type ToolContext = {
  subject: string;
  scopes?: readonly string[];
  services: ToolServices;
};

export type McpTool = {
  audience: ToolAudience;
  scope?: string;
  register(server: McpServer, context: ToolContext): void;
};

// Only tools explicitly listed here can be registered.
const tools: readonly McpTool[] = [deviceStatusTool, readFileTool, writeFileTool, fileTransferTool, uploadedFileWriteTool, editFileTool, deleteFileTool, listFilesTool, terminalTool, backgroundJobsToolset, projectCreateTool, projectContextTool, projectListTool, taskUpsertTool, checkpointSaveTool];

export function registerMcpTools(server: McpServer, context: ToolContext) {
  for (const tool of tools) {
    if ((!tool.scope || context.scopes?.includes(tool.scope)) && toolPolicy(tool.audience, context).kind === "allow") {
      tool.register(server, context);
    }
  }
}
