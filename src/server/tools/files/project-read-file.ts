import { deviceIdSchema } from "../device-id.js";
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
          "Read UTF-8 text inside the approved Execute project. Use a relative path. Supply startLine and endLine together for a 1-based inclusive range, or use offset for byte chunks. Follow nextLine or nextOffset only in its matching mode. followImports optionally scans bounded local JS/TS dependencies without executing code.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          path: z.string().min(1).max(240),
          offset: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER - 32_768)
            .optional(),
          followImports: z.boolean().optional(),
          startLine: z.number().int().min(1).max(1_000_000).optional(),
          endLine: z.number().int().min(1).max(1_000_000).optional(),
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
      async ({
        projectId,
        path,
        offset,
        startLine,
        endLine,
        chunkBytes,
        followImports,
        device_id,
      }) => {
        const lines = startLine !== undefined || endLine !== undefined;
        if (
          lines &&
          (offset !== undefined ||
            startLine === undefined ||
            endLine === undefined ||
            startLine > endLine)
        ) {
          const error = "invalid_read_range";
          return {
            isError: true,
            content: [{ type: "text", text: error }],
            structuredContent: { error },
          };
        }
        const result = await read(
          subject,
          projectId,
          path,
          offset ?? 0,
          chunkBytes,
          startLine !== undefined && endLine !== undefined
            ? { startLine, endLine }
            : undefined,
          followImports === true,
          device_id,
        );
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
