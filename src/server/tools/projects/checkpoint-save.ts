import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_WRITE_SCOPE } from "./project-create.js";
import { projectWriteInput, writeProjectOutcome } from "./write-outcome.js";

export const checkpointSaveTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "checkpoint_save",
      {
        description:
          "Use when a meaningful decision was made or work pauses, to save a short resume point for the HooshiX project. Appends a new checkpoint. To correct a decision or next step, save a new one; existing checkpoints are not edited or deleted. Do not copy the full chat or secrets.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          summary: z.string().min(1).max(3000),
          nextStep: z.string().min(1).max(1500),
          decisions: z.array(z.string().min(1).max(400)).max(10).optional(),
          blockers: z.array(z.string().min(1).max(400)).max(10).optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) =>
        writeProjectOutcome(
          () => store.saveCheckpoint(subject, input),
          "Checkpoint",
        ),
    );
  },
};
