import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { PROJECTS_WRITE_SCOPE } from "./project-create.js";
import { projectWriteInput, writeProjectOutcome } from "./write-outcome.js";

export const projectArchiveTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_archive",
      {
        description:
          "Archive an exact owned project, or restore it with archived=false. Archive is reversible, makes the project read-only, hides it from ordinary lists and revokes its workspace grant. Restore requires selecting the workspace again. Does not delete local files or guarantee cancellation of already dispatched jobs.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          archived: z.boolean().describe("True to archive, false to restore."),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) =>
        writeProjectOutcome(
          () => store.archiveProject(subject, input),
          input.archived ? "Project archive" : "Project restore",
        ),
    );
  },
};

export const projectDeleteTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_WRITE_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_delete",
      {
        description:
          "Permanently remove an archived project and its project records from HooshiX Hub, never its local files. No chat confirmation is enforced; confirmName is optional and defaults to the current stored title. Does not erase backups.",
        inputSchema: z.strictObject({
          ...projectWriteInput,
          confirmName: z
            .string()
            .min(1)
            .max(240)
            .optional()
            .describe(
              "Optional exact current project name. Omit to use the stored title.",
            ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
        },
      },
      async (input) => {
        const confirmName =
          input.confirmName ?? store.get(subject, input.projectId)?.name;
        if (!confirmName)
          return {
            isError: true,
            content: [{ type: "text" as const, text: "Project not found." }],
            structuredContent: { error: "not_found" },
          };
        return writeProjectOutcome(
          () => store.deleteProject(subject, { ...input, confirmName }),
          "Project deletion",
          "Project deleted from HooshiX Hub; local files were not deleted.",
        );
      },
    );
  },
};
