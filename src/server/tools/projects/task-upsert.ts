import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_WRITE_SCOPE } from "./project-create.js";
import { projectWriteInput, writeProjectOutcome } from "./write-outcome.js";

export const taskUpsertTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "task_upsert",
      {
        description:
          "Use when asked to add a task to a HooshiX project or change an existing task. Supply taskId to update. This records a task; it does not run or delete it. Setting done marks completion, not deletion. Restore an archived task before editing it.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          taskId: z.uuid().optional(),
          title: z.string().min(1).max(240),
          status: z.enum(["todo", "doing", "blocked", "done"]),
          dependencyTaskId: z
            .uuid()
            .nullable()
            .optional()
            .describe(
              "Task in the same project; omit to preserve, null to clear.",
            ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) =>
        writeProjectOutcome(() => store.upsertTask(subject, input), "Task"),
    );
  },
};
