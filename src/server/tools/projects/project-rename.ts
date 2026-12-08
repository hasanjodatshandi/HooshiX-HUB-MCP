import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_WRITE_SCOPE } from "./project-create.js";
import { projectWriteInput, writeProjectOutcome } from "./write-outcome.js";

export const projectRenameTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_rename",
      {
        description:
          "Rename an existing HooshiX project only when the user explicitly asks. Resolve the project and revision with project_context first. Does not change the project ID, goals, tasks, checkpoints, or folders.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          name: z.string().min(1).max(240).describe("New project name."),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) =>
        writeProjectOutcome(() => store.rename(subject, input), "Project name"),
    );
  },
};
