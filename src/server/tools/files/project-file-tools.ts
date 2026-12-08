import { z } from "zod/v4";
import { parseEditFileInput } from "../../../extension/edit-file-rules.cjs";
import {
  listCursorPattern,
  parseListFilesInput,
} from "../../../extension/list-files-rules.cjs";
import { MAX_WRITE_BYTES } from "../../../extension/write-file-rules.cjs";
import {
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_LIST_SCOPE,
} from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

const path = z.string().min(1).max(480);
const projectId = z.uuid();
function securitySchemes(scope: string) {
  return [{ type: "oauth2", scopes: [PROJECTS_READ_SCOPE, scope] }];
}

export const projectListFilesTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_LIST_SCOPE,
  register(server, { subject, scopes, services }) {
    const list = services.hub?.listProjectFiles;
    if (!list || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_list_files",
      {
        description:
          "List direct children of an approved Execute project directory. Use '.' for its root. Continue with nextCursor and the same project and directory.",
        inputSchema: z.strictObject({
          projectId,
          path,
          cursor: z.string().regex(listCursorPattern).optional(),
        }),
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { securitySchemes: securitySchemes(MCP_FILES_LIST_SCOPE) },
      },
      async (raw) => {
        const input = parseListFilesInput(raw);
        const result = input
          ? await list(subject, raw.projectId, {
              path: input.path,
              ...(input.cursor ? { cursor: input.cursor } : {}),
            })
          : { error: "invalid_input" };
        return "error" in result
          ? {
              isError: true,
              content: [{ type: "text", text: result.error }],
              structuredContent: { error: result.error },
            }
          : {
              content: [{ type: "text", text: JSON.stringify(result) }],
              structuredContent: result,
            };
      },
    );
  },
};

export const projectEditFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_EDIT_SCOPE,
  register(server, { subject, scopes, services }) {
    const edit = services.hub?.editProjectFile;
    if (!edit || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_edit_file",
      {
        description:
          "Insert text into an existing UTF-8 file in the approved Execute project folder, with exact local approval by default. Never creates a file. Verify the file before retrying an unconfirmed edit.",
        inputSchema: z.strictObject({
          projectId,
          path,
          text: z.string().min(1).max(MAX_WRITE_BYTES),
          position: z.discriminatedUnion("at", [
            z.strictObject({ at: z.literal("start") }),
            z.strictObject({ at: z.literal("end") }),
            z.strictObject({
              at: z.literal("position"),
              line: z.int().positive(),
              column: z.int().positive(),
            }),
          ]),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        },
        _meta: { securitySchemes: securitySchemes(MCP_FILES_EDIT_SCOPE) },
      },
      async (raw) => {
        const input = parseEditFileInput(raw);
        const result = input
          ? await edit(subject, raw.projectId, input)
          : { error: "invalid_input" };
        return "error" in result
          ? {
              isError: true,
              content: [{ type: "text", text: result.error }],
              structuredContent: { error: result.error },
            }
          : {
              content: [{ type: "text", text: "Project file edited." }],
              structuredContent: result,
            };
      },
    );
  },
};
