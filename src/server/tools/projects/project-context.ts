import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { matchProject } from "./project-selection.js";

export const PROJECTS_READ_SCOPE = "mcp:projects:read";

function problem(
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
    structuredContent: { error, ...extra },
  };
}

export const projectContextTool: McpTool = {
  audience: "authenticated",
  scope: PROJECTS_READ_SCOPE,
  register(server, { subject, services }) {
    const store = services.projects;
    if (!store) return;
    server.registerTool(
      "project_context",
      {
        description:
          "Use to open or resume a HooshiX project. For a name-based request pass the user's wording as projectName, not a guessed ID. Name-based lookup only finds active projects. Pass projectId only if the user provided or confirmed it; with an exact ID, archived projects can still be inspected read-only. For ambiguous_project, present the choices and ask. For not_found, stop; do not use file, device, web, or help tools to replace this lookup.",
        inputSchema: z.strictObject({
          projectId: z
            .uuid()
            .optional()
            .describe("Only a project ID provided or confirmed by the user."),
          projectName: z
            .string()
            .trim()
            .min(1)
            .max(240)
            .optional()
            .describe(
              "Name or name fragment as entered by the user. Supply exactly one of projectName or projectId.",
            ),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ projectId, projectName }) => {
        if (!!projectId === !!projectName)
          return problem(
            "invalid_input",
            "Supply exactly one project name or a confirmed project ID.",
          );
        try {
          if (projectName !== undefined) {
            const result = await store.list(subject, projectName);
            if (result.kind !== "ok")
              return problem("invalid_input", "Invalid project name.");
            const match = matchProject(
              projectName,
              result.projects,
              result.nextCursor,
            );
            if (match.kind === "ambiguous")
              return problem(
                "ambiguous_project",
                "More than one project matches. Ask the user which project they mean before opening one.",
                {
                  choices: match.choices.map(({ id, name }) => ({ id, name })),
                  moreMatches: result.nextCursor !== null,
                },
              );
            projectId = match.kind === "matched" ? match.project.id : undefined;
          }
          const context = projectId
            ? await store.getContext(subject, projectId)
            : undefined;
          return context
            ? {
                content: [
                  {
                    type: "text",
                    text:
                      context.project.archivedAt !== undefined
                        ? "Archived project retrieved (read-only)."
                        : "Saved project retrieved.",
                  },
                ],
                structuredContent: context,
              }
            : problem("not_found", "Project not found.");
        } catch {
          return problem("unavailable", "Project storage is unavailable.");
        }
      },
    );
  },
};
