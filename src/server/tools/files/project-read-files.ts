import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import { MCP_FILES_READ_SCOPE } from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

export const projectReadFilesTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_READ_SCOPE,
  register(server, { subject, scopes, services }) {
    const read = services.hub?.readProjectFiles;
    if (!read || !scopes?.includes(PROJECTS_READ_SCOPE)) return;
    server.registerTool(
      "project_read_files",
      {
        description:
          "Read up to eight explicit UTF-8 files in an approved Execute project. Default: up to 4 KiB per file (32 KiB total). Set readFull=true to return complete files up to the 180 KiB serialized response budget; files that do not fit report response_limit.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          paths: z
            .array(z.string().min(1).max(240))
            .min(1)
            .max(8)
            .refine((paths) => new Set(paths).size === paths.length),
          chunkBytes: z
            .number()
            .int()
            .min(4)
            .max(4096)
            .default(4096)
            .describe("Preview bytes per file; ignored when readFull is true."),
          readFull: z
            .boolean()
            .optional()
            .describe(
              "Default false. True reads each file in full within the 180 KiB serialized batch limit; oversized files return response_limit rather than partial text.",
            ),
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
      async ({ projectId, paths, chunkBytes, readFull, device_id }) => {
        const result = await read(
          subject,
          projectId,
          paths,
          chunkBytes,
          readFull,
          device_id,
        );
        if ("error" in result)
          return {
            isError: true,
            content: [{ type: "text", text: String(result.error) }],
            structuredContent: result,
          };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    );
  },
};
