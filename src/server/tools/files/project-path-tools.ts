import { z } from "zod/v4";
import { MCP_FILES_READ_SCOPE, MCP_FILES_WRITE_SCOPE, MCP_FILES_DELETE_SCOPE } from "../../../mcp-access.js";
import { PROJECTS_READ_SCOPE } from "../projects/project-context.js";
import type { McpTool } from "../register-tools.js";
import type { ProjectPathKind } from "../../../extension/project-path-rules.cjs";

const write = MCP_FILES_WRITE_SCOPE;
const remove = MCP_FILES_DELETE_SCOPE;
const operations: readonly {
  name: string; kind: ProjectPathKind; pair?: true; scopes: readonly string[]; description: string;
}[] = [
  { name: "project_create_directory", kind: "mkdir", scopes: [write], description: "Create one folder; its parent must exist." },
  { name: "project_copy_file", kind: "copy_file", pair: true, scopes: [MCP_FILES_READ_SCOPE, write], description: "Copy one regular file of up to 16 MiB without overwriting the destination." },
  { name: "project_move_file", kind: "move_file", pair: true, scopes: [write, remove], description: "Move one regular file without overwriting its destination." },
  { name: "project_rename_file", kind: "rename_file", pair: true, scopes: [write, remove], description: "Rename one file within its current parent without overwriting another file." },
  { name: "project_move_directory", kind: "move_directory", pair: true, scopes: [write, remove], description: "Move one folder without overwriting or merging into another folder." },
  { name: "project_delete_directory", kind: "rmdir", scopes: [remove], description: "Permanently remove one empty folder; never deletes contents." },
];

export const projectPathTools: McpTool = {
  audience: "authenticated",
  register(server, { subject, scopes, services }) {
    const run = services.hub?.runProjectPathOperation;
    if (!run) return;
    for (const operation of operations) {
      const required = [PROJECTS_READ_SCOPE, ...operation.scopes];
      if (!required.every(scope => scopes?.includes(scope)) || !services.hub?.projectPathEnabled?.(operation.kind)) continue;
      const path = z.string().min(1).max(480);
      server.registerTool(operation.name, {
        description: operation.description +
          " Only relative paths within the same linked Execute project. Requires exact local VS Code approval. Verify paths before retrying an unknown outcome.",
        inputSchema: z.strictObject({ projectId: z.uuid(), path, to: operation.pair ? path : z.never().optional() }),
        annotations: { readOnlyHint: false, destructiveHint: operation.scopes.includes(remove), idempotentHint: false },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: required }] },
      }, async ({ projectId, path, to }) => {
        const result = await run(subject, projectId, { kind: operation.kind, path, to });
        const error = "error" in result ? result.error : undefined;
        return {
          ...(error ? { isError: true } : {}),
          content: [{ type: "text", text: error ?? "Project path operation applied." }],
          structuredContent: result,
        };
      });
    }
  },
};
