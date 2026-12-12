import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_READ_SCOPE } from "./project-context.js";

export const projectOverviewTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_overview",
      {
        description:
          "See active HooshiX projects at a glance: latest saved summary, recorded blockers, and next step. A null checkpoint means no checkpoint is recorded; do not infer status from missing data or assume saved information is current. Use nextCursor with the same account to read the next page. Does not access VS Code or change anything.",
        inputSchema: z.strictObject({
          cursor: z
            .uuid()
            .optional()
            .describe("The previous overview page's nextCursor."),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ cursor }) => {
        try {
          const result = await store.listOverview(subject, cursor);
          if (result.kind === "ok") {
            return {
              content: [{ type: "text", text: "Project overview retrieved." }],
              structuredContent: {
                projects: result.projects,
                nextCursor: result.nextCursor,
              },
            };
          }
          return {
            isError: true,
            content: [
              { type: "text", text: "Invalid project overview cursor." },
            ],
            structuredContent: { error: "invalid_input" },
          };
        } catch {
          return {
            isError: true,
            content: [
              { type: "text", text: "Project storage is unavailable." },
            ],
            structuredContent: { error: "unavailable" },
          };
        }
      },
    );
  },
};
