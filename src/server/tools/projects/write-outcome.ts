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
type Outcome =
  | { kind: "ok"; value: { id: string; revision: number; savedAt: number } }
  | { kind: "invalid_input" | "not_found" | "conflict" };

export function writeProjectOutcome(action: () => Outcome, label: string) {
  try {
    const result = action();
    if (result.kind === "ok")
      return {
        content: [{ type: "text" as const, text: label + " saved." }],
        structuredContent: result.value,
      };
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            result.kind === "conflict"
              ? "Project revision or request ID conflicts. Read the current project before deciding what to do."
              : result.kind === "not_found"
                ? "Project or task not found."
                : "Invalid project data.",
        },
      ],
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
