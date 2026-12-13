import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import { parseEditFileInput } from "../../../shared/edit-file-rules.cjs";
import { MCP_FILES_READ_SCOPE } from "../../../mcp-access.js";
import {
  listCursorPattern,
  parseListFilesInput,
} from "../../../shared/list-files-rules.cjs";
import { MAX_WRITE_BYTES } from "../../../shared/write-file-rules.cjs";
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
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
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
          ? await list(
              subject,
              raw.projectId,
              {
                path: input.path,
                ...(input.cursor ? { cursor: input.cursor } : {}),
              },
              raw.device_id,
            )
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
          "Insert text into an existing UTF-8 file, or request a preview using replace. Replace only previews; apply its preview with project_apply_patch. Never creates a file.",
        inputSchema: z.strictObject({
          projectId,
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          path,
          text: z.string().min(1).max(MAX_WRITE_BYTES).optional(),
          replace: z
            .strictObject({
              find: z.string().min(1).max(MAX_WRITE_BYTES),
              text: z.string().max(MAX_WRITE_BYTES),
            })
            .optional(),
          position: z
            .discriminatedUnion("at", [
              z.strictObject({ at: z.literal("start") }),
              z.strictObject({ at: z.literal("end") }),
              z.strictObject({
                at: z.literal("position"),
                line: z.int().positive(),
                column: z.int().positive(),
              }),
            ])
            .optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        },
        _meta: { securitySchemes: securitySchemes(MCP_FILES_EDIT_SCOPE) },
      },
      async (raw) => {
        if (
          raw.replace &&
          (raw.position !== undefined || raw.text !== undefined)
        )
          return {
            isError: true,
            content: [{ type: "text", text: "invalid_input" }],
            structuredContent: { error: "invalid_input" },
          };
        if (raw.replace) {
          const preview = services.hub?.previewProjectPatch;
          const result =
            preview && scopes.includes(MCP_FILES_READ_SCOPE)
              ? await preview(
                  subject,
                  raw.projectId,
                  [{ type: "replace", path: raw.path, ...raw.replace }],
                  raw.device_id,
                )
              : { error: "project_patch_unavailable" };
          return {
            ...("error" in result ? { isError: true } : {}),
            content: [
              {
                type: "text",
                text:
                  "error" in result
                    ? String(result.error)
                    : JSON.stringify(result),
              },
            ],
            structuredContent: result,
          };
        }
        const input = parseEditFileInput(raw);
        const result = input
          ? await edit(subject, raw.projectId, input, raw.device_id)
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
