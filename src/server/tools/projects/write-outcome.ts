import { z } from "zod/v4";

export const projectWriteInput = {
  projectId: z
    .uuid()
    .describe("Stable ID from project_create or project_list."),
  expectedRevision: z
    .number()
    .int()
    .positive()
    .describe(
      "Project revision from the latest project_context or successful write.",
    ),
  requestId: z
    .string()
    .min(1)
    .max(128)
    .describe(
      "Stable ID for this request. Reuse it and all inputs when retrying an unconfirmed save.",
    ),
};
const errors = {
  conflict:
    "Project revision or request ID conflicts. Read the current project before deciding what to do.",
  not_found: "Project or task not found.",
  invalid_input: "Invalid project data.",
  project_archived: "This project is archived. Restore it before editing.",
  archive_required: "Archive the project before permanently deleting it.",
  name_mismatch:
    "The confirmed name does not exactly match the current project title.",
} as const;

type Outcome =
  | { kind: "ok"; value: { id: string; revision: number; savedAt: number } }
  | { kind: keyof typeof errors };

export async function writeProjectOutcome(
  action: () => Outcome | Promise<Outcome>,
  label: string,
  successMessage = label + " saved.",
) {
  try {
    const result = await action();
    if (result.kind === "ok")
      return {
        content: [{ type: "text" as const, text: successMessage }],
        structuredContent: result.value,
      };
    return {
      isError: true,
      content: [{ type: "text" as const, text: errors[result.kind] }],
      structuredContent: { error: result.kind },
    };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "Save could not be confirmed. Retry with the same request ID and inputs.",
        },
      ],
      structuredContent: { error: "save_unconfirmed" },
    };
  }
}
