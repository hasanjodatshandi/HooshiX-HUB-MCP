import { deviceIdSchema } from "./device-id.js";
import { z } from "zod/v4";
import { MCP_TERMINAL_SCOPE } from "../../mcp-access.js";
import type { McpTool } from "./register-tools.js";

export const terminalTool: McpTool = {
  audience: "authenticated",
  scope: MCP_TERMINAL_SCOPE,
  register(server, { subject, services }) {
    const run = services.hub?.runTerminal;
    if (!run) return;
    server.registerTool(
      "terminal",
      {
        description:
          "Run any shell command on the connected device (Linux, macOS, or Windows) and return stdout, stderr, the exit code, and whether it timed out. There is no command restriction or sandbox. When the command uses sudo, VS Code asks the user for the password before it runs; cancelling the prompt cancels the command. Default timeout is 10 minutes (max 1 hour), and stdout plus stderr share a 10 MiB cap marked as truncated.",
        inputSchema: z.strictObject({
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required with multiple paired devices.",
            ),
          command: z
            .string()
            .min(1)
            .max(16_000)
            .describe("The exact command to run in the platform shell."),
          cwd: z
            .string()
            .min(1)
            .max(1024)
            .optional()
            .describe(
              "Working directory. An absolute path is used as is; a relative path resolves against the device work folder. Defaults to the work folder or the home directory.",
            ),
          timeout_ms: z
            .number()
            .int()
            .min(1_000)
            .max(3_600_000)
            .optional()
            .describe(
              "Maximum runtime in milliseconds. Defaults to 600000 (10 minutes).",
            ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [MCP_TERMINAL_SCOPE] }],
        },
      },
      async (raw) => {
        const result = await run(subject, raw);
        return "error" in result
          ? {
              isError: true,
              content: [{ type: "text", text: String(result.error) }],
              structuredContent: result,
            }
          : {
              content: [{ type: "text", text: JSON.stringify(result) }],
              structuredContent: result,
            };
      },
    );
  },
};
