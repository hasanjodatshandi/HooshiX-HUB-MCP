import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_READ_SCOPE } from "./project-context.js";
import { matchProject } from "./project-selection.js";

export const projectListTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_list",
      {
        description:
          "Use to list HooshiX projects or find a project by title before resuming it. If matchStatus is ambiguous, ask which project and do not open one; if not_found, do not inspect the device or files. Ordinary listing is active-only; choose archived or all explicitly. Reuse the cursor only with the same account, state, and search.",
        inputSchema: z.strictObject({
          state: z.enum(["active", "archived", "all"]).optional(),
          query: z
            .string()
            .max(240)
            .optional()
            .describe("Optional project title or title fragment."),
          cursor: z
            .uuid()
            .optional()
            .describe("The previous page's nextCursor."),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ query, cursor, state }) => {
        try {
          const result = await store.list(subject, query, cursor, state);
          if (result.kind === "ok") {
            const match =
              query && !cursor
                ? matchProject(query, result.projects, result.nextCursor)
                : undefined;
            const message =
              match?.kind === "ambiguous"
                ? "More than one project matches. Ask the user which project they mean."
                : match?.kind === "not_found"
                  ? "No project matches."
                  : "HooshiX projects retrieved.";
            return {
              content: [{ type: "text", text: message }],
              structuredContent: {
                projects: result.projects,
                nextCursor: result.nextCursor,
                ...(match ? { matchStatus: match.kind } : {}),
              },
            };
          }
          return {
            isError: true,
            content: [
              { type: "text", text: "Invalid project search or cursor." },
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
