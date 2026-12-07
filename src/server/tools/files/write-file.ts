import { z } from "zod/v4";
import {
  MAX_WRITE_BYTES,
  parseWriteFileInput,
} from "../../../extension/write-file-rules.cjs";
import { MCP_FILES_WRITE_SCOPE } from "../../../mcp-access.js";
import type { McpTool } from "../register-tools.js";

export const writeFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_WRITE_SCOPE,
  register(server, { subject, services }) {
    const write = services.hub?.writeDeviceFile;
    if (!write) return;
    server.registerTool(
      "write_file",
      {
        description:
          "Create a new UTF-8 text file inside the folder approved in VS Code. Use a relative path in an existing directory. Never replaces existing files. If device_unavailable is returned, the outcome may be unknown; check before retrying.",
        inputSchema: {
          path: z.string().min(1).max(480),
          text: z
            .string()
            .max(MAX_WRITE_BYTES)
            .describe("UTF-8 file contents, at most 4,096 bytes."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [
            { type: "oauth2", scopes: [MCP_FILES_WRITE_SCOPE] },
          ],
        },
      },
      async (input) => {
        const parsed = parseWriteFileInput(input);
        const result = parsed
          ? await write(subject, parsed.path, parsed.text)
          : { error: "invalid_input" };
        return "error" in result
          ? { isError: true, content: [{ type: "text", text: result.error }] }
          : {
              content: [{ type: "text", text: "File created." }],
              structuredContent: result,
            };
      },
    );
  },
};
