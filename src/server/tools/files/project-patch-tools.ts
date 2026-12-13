import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import {
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_READ_SCOPE,
} from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";

const path = z.string().min(1).max(480);
const text = z.string().max(4096);
const find = z.string().min(1).max(4096);
const projectId = z.uuid();
const at = z.enum(["start", "end"]);
const patch = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("replace"), path, find, text }),
  z.strictObject({ type: z.literal("append"), path, at, text: text.min(1) }),
]);
const permissions = [
  PROJECTS_READ_SCOPE,
  MCP_FILES_READ_SCOPE,
  MCP_FILES_EDIT_SCOPE,
];
const _meta = { securitySchemes: [{ type: "oauth2", scopes: permissions }] };
function response(result: Record<string, unknown>) {
  return {
    ...("error" in result ? { isError: true } : {}),
    content: [
      {
        type: "text" as const,
        text:
          typeof result.error === "string"
            ? result.error
            : JSON.stringify(result),
      },
    ],
    structuredContent: result,
  };
}

export const projectPatchTools: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_EDIT_SCOPE,
  register(server, { subject, scopes, services }) {
    const preview = services.hub?.previewProjectPatch,
      apply = services.hub?.applyProjectPatch;
    if (
      !preview ||
      !apply ||
      !permissions.every((scope) => scopes?.includes(scope))
    )
      return;
    server.registerTool(
      "project_preview_patch",
      {
        description:
          "Preview exact replace or append changes to explicit existing files only. Does not write. Use its previewId to apply successful entries.",
        inputSchema: z.strictObject({
          projectId,
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          patches: z.array(patch).min(1).max(8),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false },
        _meta,
      },
      async ({ projectId, patches, device_id }) =>
        response(await preview(subject, projectId, patches, device_id)),
    );
    server.registerTool(
      "project_search_replace_multi",
      {
        description:
          "Preview an exact find/replace across explicit existing files. Skip missing or ambiguous matches. Does not write.",
        inputSchema: z.strictObject({
          projectId,
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          paths: z.array(path).min(1).max(8),
          find,
          text,
        }),
        annotations: { readOnlyHint: true, destructiveHint: false },
        _meta,
      },
      async ({ projectId, paths, find, text, device_id }) =>
        response(
          await preview(
            subject,
            projectId,
            paths.map((path) => ({ type: "replace", path, find, text })),
            device_id,
          ),
        ),
    );
    server.registerTool(
      "project_append_file_multi",
      {
        description:
          "Preview appending text to the start or end of explicit existing files. Does not create or write files.",
        inputSchema: z.strictObject({
          projectId,
          device_id: deviceIdSchema
            .optional()
            .describe(
              "Device ID from device_status. Required when this project is linked on multiple devices.",
            ),
          paths: z.array(path).min(1).max(8),
          at,
          text: text.min(1),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false },
        _meta,
      },
      async ({ projectId, paths, at, text, device_id }) =>
        response(
          await preview(
            subject,
            projectId,
            paths.map((path) => ({ type: "append", path, at, text })),
            device_id,
          ),
        ),
    );
    server.registerTool(
      "project_apply_patch",
      {
        description:
          "Apply only the exact preview to the approved Execute folder without a local confirmation prompt. Not atomic across files. Reuse the same requestId for an uncertain reply; do not generate a new preview to retry without inspecting files.",
        inputSchema: z.strictObject({
          projectId,
          previewId: z.uuid(),
          requestId: z.string().min(1).max(120),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
        },
        _meta,
      },
      async ({ projectId, previewId, requestId }) =>
        response(await apply(subject, projectId, previewId, requestId)),
    );
  },
};
