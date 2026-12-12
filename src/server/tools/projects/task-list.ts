import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_READ_SCOPE } from "./project-context.js";

export const taskListTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "task_list",
      {
        description:
          "List tasks in one project. Active (not archived) is the default and includes done tasks. Filter by status and choose state active, archived, or all. Use nextCursor with the same filters.",
        inputSchema: z.strictObject({
          projectId: z.uuid(),
          status: z.enum(["todo", "doing", "blocked", "done"]).optional(),
          state: z.enum(["active", "archived", "all"]).optional(),
          cursor: z.uuid().optional(),
        }),
        annotations: { readOnlyHint: true },
      },
      async (input) => {
        const result = await store.listTasks(subject, input.projectId, input);
        if (result.kind !== "ok")
          return {
            isError: true,
            content: [{ type: "text", text: "Project not found." }],
            structuredContent: { error: "not_found" },
          };
        return {
          content: [{ type: "text", text: "Project tasks retrieved." }],
          structuredContent: {
            tasks: result.tasks,
            nextCursor: result.nextCursor,
          },
        };
      },
    );
  },
};
