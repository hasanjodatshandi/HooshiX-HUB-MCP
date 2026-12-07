import { z } from "zod/v4";
import {
  MAX_TRANSFER_BYTES,
  MAX_WRITE_BYTES,
} from "../../../extension/write-file-rules.cjs";
import { MCP_FILES_WRITE_SCOPE } from "../../../mcp-access.js";
import type { McpTool } from "../register-tools.js";

const metadata = {
  securitySchemes: [{ type: "oauth2", scopes: [MCP_FILES_WRITE_SCOPE] }],
};

function reply(result: Record<string, unknown>) {
  return {
    ...("error" in result ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

export const fileTransferTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_WRITE_SCOPE,
  register(server, { subject, services }) {
    const transfers = services.fileTransfers;
    if (!transfers) return;
    server.registerTool(
      "write_file_transfer",
      {
        description:
          "Create a new UTF-8 text file, up to 100 MiB. Begin with a relative path and total UTF-8 bytes. Append nonempty chunks (at most 4,096 UTF-8 bytes each) at the returned byte offset. Finish using the transfer ID to create the file atomically, never overwriting an existing file. Cancel discards an unfinished transfer. Commit status can be unknown after device timeout; verify before retrying.",
        inputSchema: {
          action: z.enum(["begin", "append", "finish", "cancel"]),
          path: z.string().min(1).max(480).optional(),
          total_bytes: z
            .number()
            .int()
            .min(0)
            .max(MAX_TRANSFER_BYTES)
            .optional(),
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          transfer_id: z.uuid().optional(),
          offset: z.number().int().min(0).max(MAX_TRANSFER_BYTES).optional(),
          text: z.string().max(MAX_WRITE_BYTES).optional(),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
        },
        _meta: metadata,
      },
      async (input) => {
        if (
          input.action === "begin" &&
          input.path !== undefined &&
          input.total_bytes !== undefined
        )
          return reply(
            transfers.begin(
              subject,
              input.path,
              input.total_bytes,
              input.sha256,
            ),
          );
        if (input.transfer_id) {
          if (
            input.action === "append" &&
            input.offset !== undefined &&
            input.text !== undefined
          )
            return reply(
              transfers.append(
                subject,
                input.transfer_id,
                input.offset,
                input.text,
              ),
            );
          if (input.action === "finish")
            return reply(await transfers.finish(subject, input.transfer_id));
          if (input.action === "cancel")
            return reply(transfers.cancel(subject, input.transfer_id));
        }
        return reply({ error: "invalid_input" });
      },
    );
  },
};

export const uploadedFileWriteTool: McpTool = {
  audience: "authenticated",
  scope: MCP_FILES_WRITE_SCOPE,
  register(server, { subject, services }) {
    const transfers = services.fileTransfers;
    if (!transfers) return;
    server.registerTool(
      "write_uploaded_file",
      {
        description:
          "Copy a UTF-8 text file attached by the user in ChatGPT into the approved device folder. Use a new relative destination path. Maximum 100 MiB; existing files are not changed. Do not invent file objects or URLs.",
        inputSchema: {
          path: z.string().min(1).max(480),
          file: z.strictObject({
            download_url: z.string().max(8000),
            file_id: z.string().min(1).max(256),
            mime_type: z.string().max(128).optional(),
            file_name: z.string().max(512).optional(),
          }),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        _meta: { ...metadata, "openai/fileParams": ["file"] },
      },
      async ({ path, file }) =>
        reply(await transfers.writeUpload(subject, path, file.download_url)),
    );
  },
};
