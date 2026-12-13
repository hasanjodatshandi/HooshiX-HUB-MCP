import { publicDeviceId } from "../../devices/domain.js";
import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";
import { matchProject, projectDeviceDetails } from "./project-selection.js";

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
          "Use to open or resume a HooshiX project. For a name-based request pass the user's wording as projectName, not a guessed ID. Name-based lookup only finds active projects. Pass projectId only if the user provided or confirmed it; with an exact ID, archived projects can still be inspected read-only. Use device_id from device_status to narrow matching projects to the specified device. For ambiguous_project, present the returned choices and their devices. For not_found, stop; do not use file, device, web, or help tools to replace this lookup.",
        inputSchema: z.strictObject({
          device_id: deviceIdSchema
            .optional()
            .describe("Device ID from device_status."),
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
      async ({ projectId, projectName, device_id }) => {
        if (!!projectId === !!projectName)
          return problem(
            "invalid_input",
            "Supply exactly one project name or a confirmed project ID.",
          );
        const bindingId = device_id
          ? (services.hub?.resolveDeviceBindingId?.(subject, device_id) ??
            device_id)
          : undefined;
        try {
          if (projectName !== undefined) {
            const result = await store.list(
              subject,
              projectName,
              undefined,
              "active",
              bindingId,
            );
            if (result.kind !== "ok")
              return problem("invalid_input", "Invalid project name.");
            const match = matchProject(
              projectName,
              result.projects,
              result.nextCursor,
            );
            if (match.kind === "ambiguous") {
              const details = await projectDeviceDetails(
                subject,
                services,
                match.choices.map(({ id }) => id),
              );
              const choices = match.choices.map(({ id, name }) => ({
                id,
                name,
                devices: details(id),
              }));
              return problem(
                "ambiguous_project",
                "More than one project matches. Choose using the project ID or device. " +
                  JSON.stringify(choices),
                {
                  choices,
                  moreMatches: result.nextCursor !== null,
                },
              );
            }
            projectId = match.kind === "matched" ? match.project.id : undefined;
          }
          const context = projectId
            ? await store.getContext(subject, projectId)
            : undefined;
          const details = context
            ? await projectDeviceDetails(subject, services, [
                context.project.id,
              ])
            : undefined;
          const devices = context && details ? details(context.project.id) : [];
          return context &&
            (!device_id ||
              devices.some(
                (device) =>
                  device.device_id === device_id ||
                  device.device_id === publicDeviceId(bindingId!),
              ))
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
                structuredContent: { ...context, devices },
              }
            : problem("not_found", "Project not found.");
        } catch {
          return problem("unavailable", "Project storage is unavailable.");
        }
      },
    );
  },
};
