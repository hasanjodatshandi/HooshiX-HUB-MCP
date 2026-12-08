import { z } from "zod/v4";
import { MCP_FILES_READ_SCOPE } from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

export const projectReadFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_READ_SCOPE,
  register(server, { subject, scopes, services }) {
    const read = services.hub?.readProjectFile;
    if (!read || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_read_file",
      {
        description:
          "Read a UTF-8 file from this project's approved Execute folder only. Use a relative path. If nextOffset is not null, use it for the next chunk.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          path: z.string().min(1).max(240),
          offset: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER - 32_768)
            .default(0),
          chunkBytes: z.number().int().min(4).max(32_768).default(32_768),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false },
        _meta: {
          securitySchemes: [
            {
              type: "oauth2",
              scopes: [PROJECTS_READ_SCOPE, MCP_FILES_READ_SCOPE],
            },
          ],
        },
      },
      async ({ projectId, path, offset, chunkBytes }) => {
        const result = await read(subject, projectId, path, offset, chunkBytes);
        if ("error" in result)
          return {
            isError: true,
            content: [{ type: "text", text: result.error }],
            structuredContent: { error: result.error },
          };
        return {
          content: [{ type: "text", text: result.text }],
          structuredContent: result,
        };
      },
    );
  },
};
