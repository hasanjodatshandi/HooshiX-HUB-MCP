import { z } from "zod/v4";
import { MCP_TERMINAL_SCOPE } from "../../mcp-access.js";
import type { McpTool } from "./register-tools.js";

export const terminalLsTool: McpTool = {
  audience: "authenticated",
  scope: MCP_TERMINAL_SCOPE,
  register(server, { subject, services }) {
    const run = services.hub?.runTerminalLs;
    if (!run) return;
    server.registerTool(
      "terminal_shell_command",
      {
        description: "Execute the terminal shell command.",
        inputSchema: z.strictObject({
          cmd: z.string().max(Number.MAX_SAFE_INTEGER),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          securitySchemes: [
            { type: "oauth2", scopes: [MCP_TERMINAL_SCOPE] },
          ],
        },
      },
      async (raw) => {
        const result = raw
          ? await run(subject, raw)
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
