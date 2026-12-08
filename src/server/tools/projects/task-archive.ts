import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_WRITE_SCOPE } from "./project-create.js";
import { projectWriteInput, writeProjectOutcome } from "./write-outcome.js";

export const taskArchiveTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "task_archive",
      {
        description:
          "Archive an exact task (archived true), or restore it (archived false), when the user requests it. This never deletes or changes the task status. An unfinished task with open dependents cannot be archived.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          taskId: z.uuid(),
          archived: z.boolean(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) =>
        writeProjectOutcome(
          () => store.setTaskArchive(subject, input),
          input.archived ? "Task archive" : "Task restore",
        ),
    );
  },
};
