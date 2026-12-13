import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import {
  parseWriteFileInput,
  MAX_WRITE_BYTES,
} from "../../../shared/write-file-rules.cjs";
import { MCP_FILES_WRITE_SCOPE } from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

export const projectWriteFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_WRITE_SCOPE,
  register(server, { subject, scopes, services }) {
    const write = services.hub?.writeProjectFile;
    if (!write || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_write_file",
      {
        description:
          "Create a new UTF-8 file in the selected project's own folder. The project must be linked in Execute mode; no per-operation local prompt is shown. Never overwrite an existing file or retry a timeout blindly.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          path: z
            .string()
            .min(1)
            .max(480)
            .describe("Relative file path within this project's folder."),
          text: z.string().max(MAX_WRITE_BYTES),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [
            {
              type: "oauth2",
              scopes: [PROJECTS_READ_SCOPE, MCP_FILES_WRITE_SCOPE],
            },
          ],
        },
      },
      async ({ projectId, path, text, device_id }) => {
        const file = parseWriteFileInput({ path, text });
        const result = file
          ? await write(subject, projectId, file.path, file.text, device_id)
          : { error: "invalid_input" };
        return "error" in result
          ? {
              isError: true,
              content: [{ type: "text", text: result.error }],
              structuredContent: { error: result.error },
            }
          : {
              content: [{ type: "text", text: "Project file created." }],
              structuredContent: result,
            };
      },
    );
  },
};
