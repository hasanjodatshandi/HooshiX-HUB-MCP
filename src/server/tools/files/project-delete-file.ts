import { z } from "zod/v4";
import { parseDeleteFileInput } from "../../../extension/delete-file-rules.cjs";
import { MCP_FILES_DELETE_SCOPE } from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

export const projectDeleteFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_DELETE_SCOPE,
  register(server, { subject, scopes, services }) {
    const remove = services.hub?.deleteProjectFile;
    if (!remove || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_delete_file",
      {
        description:
          "Permanently delete one existing file from the approved Execute project folder with exact path confirmation in VS Code by default. No folders, no trash or undo. Verify the file's status before retrying an unconfirmed result.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          path: z.string().min(1).max(480),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [
            {
              type: "oauth2",
              scopes: [PROJECTS_READ_SCOPE, MCP_FILES_DELETE_SCOPE],
            },
          ],
        },
      },
      async ({ projectId, path }) => {
        const file = parseDeleteFileInput({ path });
        const result = file
          ? await remove(subject, projectId, file.path)
          : { error: "invalid_input" };
        return "error" in result
          ? {
              isError: true,
              content: [{ type: "text", text: result.error }],
              structuredContent: { error: result.error },
            }
          : {
              content: [
                { type: "text", text: "Project file permanently deleted." },
              ],
              structuredContent: result,
            };
      },
    );
  },
};
