import { z } from "zod/v4";
import { parseDeleteFileInput } from "../../../extension/delete-file-rules.cjs";
import { MCP_FILES_DELETE_SCOPE } from "../../../mcp-access.js";
import type { McpTool } from "../register-tools.js";

export const deleteFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_DELETE_SCOPE,
  register(server, { subject, services }) {
    const remove = services.hub?.deleteDeviceFile;
    if (!remove) return;
    server.registerTool(
      "delete_file",
      {
        description:
          "Permanently delete one existing file from the approved VS Code folder, with the separate delete permission. No folders, no trash or undo. Verify the file's status before retrying an unconfirmed result.",
        inputSchema: { path: z.string().min(1).max(480) },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [
            { type: "oauth2", scopes: [MCP_FILES_DELETE_SCOPE] },
          ],
        },
      },
      async (raw) => {
        const input = parseDeleteFileInput(raw);
        const result = input
          ? await remove(subject, input.path)
          : { error: "invalid_input" };
        return "error" in result
          ? { isError: true, content: [{ type: "text", text: result.error }] }
          : {
              content: [{ type: "text", text: "File permanently deleted." }],
              structuredContent: result,
            };
      },
    );
  },
};
