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
    server.registerTool("project_read_files", {
      description: "Read one UTF-8 chunk from each of up to eight explicit paths in one approved Execute project. Maximum 4 KiB per file; results and errors are reported separately.",
      inputSchema: z.strictObject({
        projectId: z.uuid(),
        paths: z.array(z.string().min(1).max(240)).min(1).max(8)
          .refine(paths => new Set(paths).size === paths.length),
        chunkBytes: z.number().int().min(4).max(4096).default(4096),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [PROJECTS_READ_SCOPE, MCP_FILES_READ_SCOPE] }] },
    }, async ({ projectId, paths, chunkBytes }) => {
      const result = await read(subject, projectId, paths, chunkBytes);
      if ("error" in result) return {
        isError: true, content: [{ type: "text", text: String(result.error) }], structuredContent: result,
      };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    });
  },
};
