import { deviceIdSchema } from "../device-id.js";
import { z } from "zod/v4";
import {
  MCP_FILES_READ_SCOPE,
  MCP_FILES_WRITE_SCOPE,
  MCP_FILES_DELETE_SCOPE,
} from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";
import type { ProjectPathKind } from "../../../shared/project-path-rules.cjs";

const write = MCP_FILES_WRITE_SCOPE;
const remove = MCP_FILES_DELETE_SCOPE;
const operations: readonly {
  name: string;
  kind: ProjectPathKind;
  pair?: true;
  scopes: readonly string[];
  description: string;
}[] = [
  {
    name: "project_create_directory",
    kind: "mkdir",
    scopes: [write],
    description: "Create one folder; its parent must exist.",
  },
  {
    name: "project_copy_file",
    kind: "copy_file",
    pair: true,
    scopes: [MCP_FILES_READ_SCOPE, write],
    description:
      "Copy one regular file without a fixed size limit or overwriting its destination. The request has 55 seconds to start and up to 30 minutes to execute. Use the returned jobId with the same projectId to check the outcome.",
  },
  {
    name: "project_move_file",
    kind: "move_file",
    pair: true,
    scopes: [write, remove],
    description: "Move one regular file without overwriting its destination.",
  },
  {
    name: "project_rename_file",
    kind: "rename_file",
    pair: true,
    scopes: [write, remove],
    description:
      "Rename one file within its current parent without overwriting another file.",
  },
  {
    name: "project_move_directory",
    kind: "move_directory",
    pair: true,
    scopes: [write, remove],
    description:
      "Move one folder without overwriting or merging into another folder.",
  },
  {
    name: "project_delete_directory",
    kind: "rmdir",
    scopes: [remove],
    description:
      "Permanently remove one folder. Default: empty folders only. Set recursive=true to remove the folder and all eligible contents within the approved Execute folder. It is not sent to Trash; interrupted deletion may be partial.",
  },
];

export const projectPathTools: McpTool = {
  audience: "authenticated",
  register(server, { subject, scopes, services }) {
    const run = services.hub?.runProjectPathOperation;
    if (!run) return;
    for (const operation of operations) {
      const required = [PROJECTS_READ_SCOPE, ...operation.scopes];
      if (
        !required.every((scope) => scopes?.includes(scope)) ||
        !services.hub?.projectPathEnabled?.(operation.kind)
      )
        continue;
      const path = z.string().min(1).max(480);
      const start = z.strictObject({
        projectId: z.uuid(),
        device_id: deviceIdSchema
          .optional()
          .describe(
            "Device ID from device_status. Required when this project is linked on multiple devices.",
          ),
        path,
        to: operation.pair ? path : z.never().optional(),
      });
      const schema =
        operation.kind === "copy_file"
          ? z
              .strictObject({
                projectId: z.uuid(),
                device_id: deviceIdSchema
                  .optional()
                  .describe(
                    "Device ID from device_status. Required when this project is linked on multiple devices.",
                  ),
                path: path.optional(),
                to: path.optional(),
                jobId: z.uuid().optional(),
              })
              .refine(
                (x) =>
                  x.jobId
                    ? x.path === undefined && x.to === undefined
                    : !!x.path && !!x.to,
                "Provide either path and to to start a copy, or jobId to check it.",
              )
          : operation.kind === "rmdir"
            ? z.strictObject({
                projectId: z.uuid(),
                device_id: deviceIdSchema
                  .optional()
                  .describe(
                    "Device ID from device_status. Required when this project is linked on multiple devices.",
                  ),
                path,
                recursive: z
                  .boolean()
                  .optional()
                  .describe(
                    "Default false. True permanently deletes the directory and its contents within the approved Execute folder.",
                  ),
              })
            : start;
      server.registerTool(
        operation.name,
        {
          description:
            operation.description +
            " Only relative paths within the same linked Execute project. No local confirmation prompt is requested; the Execute grant, scopes, and path rules still apply. Verify paths before retrying an unknown outcome.",
          inputSchema: schema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: operation.scopes.includes(remove),
            idempotentHint: false,
          },
          _meta: { securitySchemes: [{ type: "oauth2", scopes: required }] },
        },
        async (input: {
          projectId: string;
          device_id?: string | undefined;
          path?: string | undefined;
          to?: string | undefined;
          jobId?: string | undefined;
          recursive?: boolean | undefined;
        }) => {
          const result = await run(
            subject,
            input.projectId,
            "jobId" in input && input.jobId
              ? { jobId: input.jobId }
              : {
                  kind:
                    operation.kind === "rmdir" && input.recursive === true
                      ? "rmdir_tree"
                      : operation.kind,
                  path: input.path,
                  to: input.to,
                },
            input.device_id,
          );
          const error = "error" in result ? result.error : undefined;
          return {
            ...(error ? { isError: true } : {}),
            content: [
              {
                type: "text" as const,
                text:
                  error ??
                  ("jobId" in result
                    ? JSON.stringify(result)
                    : "Project path operation applied."),
              },
            ],
            structuredContent: result,
          };
        },
      );
    }
  },
};
