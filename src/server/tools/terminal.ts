import { z } from "zod/v4";
import { MCP_TERMINAL_SCOPE } from "../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "./projects/project-context.js";
import { MCP_FILES_READ_SCOPE } from "../../mcp-access.js";
import type { McpTool } from "./register-tools.js";

export const terminalTool: McpTool = {
  audience: "authenticated",
  scope: MCP_TERMINAL_SCOPE,
  register(server, { subject, services, scopes }) {
    const run = services.hub?.runTerminal;
    if (!run) return;
    server.registerTool(
      "terminal_execute",
      {
        description:
          "Request one locally approved Linux terminal action. Isolated mode runs the exact command in a temporary sandbox with no host project files, network, GPU or Docker. Project mode runs on the approved original project, read-only, with temporary output; use projectId and optional cwd. Host mode only reports local GPU status or lists installed Ollama models. Every request needs local VS Code approval. No sudo.",
        inputSchema: z.strictObject({
          mode: z.enum(["isolated", "host", "project"]),
          projectId: z.string().uuid().optional(),
          cwd: z.string().max(360).optional(),
          command: z
            .string()
            .min(1)
            .max(1200)
            .optional()
            .describe(
              "Required in isolated and project modes; omit for host mode.",
            ),
          operation: z
            .enum(["gpu_status", "ollama_models"])
            .optional()
            .describe("Required in host mode; omit for isolated mode."),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [MCP_TERMINAL_SCOPE] }],
        },
      },
      async (raw) => {
        if (
          raw.mode === "project" &&
          (!scopes?.includes(PROJECTS_READ_SCOPE) ||
            !scopes.includes(MCP_FILES_READ_SCOPE))
        )
          return {
            isError: true,
            content: [{ type: "text", text: "project_read_scope_required" }],
          };
        const result = await run(subject, raw);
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
