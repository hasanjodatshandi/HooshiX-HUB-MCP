import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";

export const PROJECTS_READ_SCOPE = "mcp:projects:read";

export const projectContextTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool("project_context", {
      description: "Use when asked to open or resume a known HooshiX project by its project ID. Returns saved project data. Never invent a project ID or create a project to look one up.",
      inputSchema: z.strictObject({
        projectId: z.uuid().describe("The saved project ID, not its title."),
      }),
      annotations: { readOnlyHint: true },
    }, async ({ projectId }) => {
      try {
        const context = store.getContext(subject, projectId);
        if (context) return {
          content: [{ type: "text", text: "Saved project retrieved." }],
          structuredContent: context,
        };
        return {
          isError: true,
          content: [{ type: "text", text: "Project not found." }],
          structuredContent: { error: "not_found" },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Project storage is unavailable." }],
          structuredContent: { error: "unavailable" },
        };
      }
    });
  },
};
