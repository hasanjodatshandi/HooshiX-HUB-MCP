import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";

export const PROJECTS_WRITE_SCOPE = "mcp:projects:write";

export const projectCreateTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_create",
      {
        description:
          "Use when asked to create a new HooshiX project. Do not use to resume an existing project. For a retry of the same request, reuse its requestId and all inputs.",
        inputSchema: z.strictObject({
          name: z.string().min(1).max(240).describe("Short project title."),
          goal: z
            .string()
            .min(1)
            .max(4000)
            .describe("What the user wants this project to accomplish."),
          requestId: z
            .string()
            .min(1)
            .max(128)
            .describe(
              "Stable unique ID for this create request. Reuse it if the outcome is unknown.",
            ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) => {
        try {
          const result = await store.create(subject, input);
          if (result.kind === "ok") {
            return {
              content: [{ type: "text", text: "Project saved." }],
              structuredContent: { project: result.project },
            };
          }
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  result.kind === "conflict"
                    ? "This request ID was already used for a different create request."
                    : "Project fields are invalid or too large.",
              },
            ],
            structuredContent: { error: result.kind },
          };
        } catch {
          // Never announce success when the database did not confirm the transaction.
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Project save could not be confirmed. Retry with the same request ID and inputs.",
              },
            ],
            structuredContent: { error: "save_unconfirmed" },
          };
        }
      },
    );
  },
};
