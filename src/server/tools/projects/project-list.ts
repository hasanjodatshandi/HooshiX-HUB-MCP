import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_READ_SCOPE } from "./project-context.js";

export const projectListTool: McpTool = {
  audience: "authenticated", scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool("project_list", {
      description: "Use to list HooshiX projects or find a project by title before resuming it. If several titles match, ask which one. Reuse the cursor only in this account and search.",
      inputSchema: z.strictObject({
        query: z.string().max(240).optional().describe("Optional project title or title fragment."),
        cursor: z.uuid().optional().describe("The previous page's nextCursor."),
      }),
      annotations: { readOnlyHint: true },
    }, async ({ query, cursor }) => {
      try {
        const result = store.list(subject, query, cursor);
        if (result.kind === "ok") return {
          content: [{ type: "text", text: "HooshiX projects retrieved." }],
          structuredContent: { projects: result.projects, nextCursor: result.nextCursor },
        };
        return { isError: true, content: [{ type: "text", text: "Invalid project search or cursor." }],
          structuredContent: { error: "invalid_input" } };
      } catch {
        return { isError: true, content: [{ type: "text", text: "Project storage is unavailable." }],
          structuredContent: { error: "unavailable" } };
      }
    });
  },
};
