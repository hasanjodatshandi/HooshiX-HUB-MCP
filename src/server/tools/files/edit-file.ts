import { z } from "zod/v4";
import { parseEditFileInput } from "../../../extension/edit-file-rules.cjs";
import { MAX_WRITE_BYTES } from "../../../extension/write-file-rules.cjs";
import { MCP_FILES_EDIT_SCOPE } from "../../../mcp-access.js";
import type { McpTool } from "../register-tools.js";

const position = z.discriminatedUnion("at", [
  z.strictObject({ at: z.literal("start") }),
  z.strictObject({ at: z.literal("end") }),
  z.strictObject({
    at: z.literal("position"),
    line: z.int().positive(),
    column: z.int().positive(),
  }),
]);

export const editFileTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_EDIT_SCOPE,
  register(server, { subject, services }) {
    const edit = services.hub?.editDeviceFile;
    if (!edit) return;
    server.registerTool(
      "edit_file",
      {
        description:
          "Insert text into an existing UTF-8 file in the approved VS Code folder. Use a relative path and start, end, or a one-based line and UTF-16 column. Never creates a file. If device_unavailable is returned, verify before retrying; the edit may already exist.",
        inputSchema: {
          path: z.string().min(1).max(480),
          text: z.string().min(1).max(MAX_WRITE_BYTES),
          position,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [MCP_FILES_EDIT_SCOPE] }],
        },
      },
      async (raw) => {
        const input = parseEditFileInput(raw);
        const result = input
          ? await edit(subject, input)
          : { error: "invalid_input" };
        return "error" in result
          ? { isError: true, content: [{ type: "text", text: result.error }] }
          : {
              content: [{ type: "text", text: "File edited." }],
              structuredContent: result,
            };
      },
    );
  },
};
