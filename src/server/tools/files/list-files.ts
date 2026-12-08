import { z } from "zod/v4";
import {
  listCursorPattern,
  parseListFilesInput,
} from "../../../extension/list-files-rules.cjs";
import { MCP_FILES_LIST_SCOPE } from "../../../mcp-access.js";
import type { McpTool } from "../register-tools.js";

export const listFilesTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_LIST_SCOPE,
  register(server, { subject, services }) {
    const list = services.hub?.listDeviceFiles;
    if (!list) return;
    server.registerTool(
      "list_files",
      {
        description:
          "List direct files and subdirectories of any directory inside the current approved VS Code folder. Use a relative directory path or '.' for its root. Does not read contents, follow links, or recurse. Pass nextCursor as cursor for the same path to continue.",
        inputSchema: {
          path: z.string().min(1).max(480),
          cursor: z.string().regex(listCursorPattern).optional(),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [MCP_FILES_LIST_SCOPE] }],
        },
      },
      async (raw) => {
        const input = parseListFilesInput(raw);
        const result = input
          ? await list(subject, {
              path: input.path,
              ...(input.cursor ? { cursor: input.cursor } : {}),
            })
          : { error: "invalid_input" };
        return "error" in result
          ? { isError: true, content: [{ type: "text", text: result.error }] }
          : {
              content: [{ type: "text", text: JSON.stringify(result) }],
              structuredContent: result,
            };
      },
    );
  },
};
