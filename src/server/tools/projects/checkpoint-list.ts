import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_READ_SCOPE } from "./project-context.js";

export const checkpointListTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "checkpoint_list",
      {
        description:
          "Read a project's saved checkpoint history, newest first, including decisions, blockers, and next steps. Pass nextCursor as cursor to read older checkpoints. Does not edit history.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          cursor: z.int().positive().optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async (input) => {
        const result = await store.listCheckpoints(
          subject,
          input.projectId,
          input.cursor,
        );
        if (result.kind !== "ok")
          return {
            isError: true,
            content: [{ type: "text", text: "Project not found." }],
            structuredContent: { error: "not_found" },
          };
        return {
          content: [{ type: "text", text: "Checkpoint history retrieved." }],
          structuredContent: {
            checkpoints: result.checkpoints,
            nextCursor: result.nextCursor,
          },
        };
      },
    );
  },
};
