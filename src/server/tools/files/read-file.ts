import { z } from "zod/v4";
import type { McpTool } from "../register-tools.js";

export const readFileTool: McpTool = {
  audience: "authenticated",
  scope: "mcp:files:read",
  register(server, { subject, services }) {
    if (!services.hub?.readDeviceFile) return;
    server.registerTool(
      "read_file",
      {
        description:
          "Read a UTF-8 text file from the folder authorized in your VS Code extension. Use a relative path. The default response contains up to 32,768 bytes of file content; use chunkBytes up to 32,768 for a larger chunk. If nextOffset is not null, call read_file again with the same path and offset set to nextOffset. Repeat only as needed. Null means end of file.",
        inputSchema: {
          path: z
            .string()
            .min(1)
            .max(240)
            .describe("Relative file path in the authorized folder."),
          offset: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER - 32_768)
            .default(0)
            .describe(
              "Start byte, zero for the first chunk; otherwise use nextOffset from the previous result.",
            ),
          chunkBytes: z
            .number()
            .int()
            .min(4)
            .max(32_768)
            .default(32_768)
            .describe("Maximum text bytes to return in this call."),
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async ({ path, offset, chunkBytes }) => {
        const result = await services.hub?.readDeviceFile?.(
          subject,
          path,
          offset,
          chunkBytes,
        );
        if (!result || "error" in result)
          return {
            isError: true,
            content: [
              { type: "text", text: result?.error ?? "device_unavailable" },
            ],
          };
        return {
          content:
            result.nextOffset === null
              ? [{ type: "text", text: result.text }]
              : [
                  { type: "text", text: result.text },
                  {
                    type: "text",
                    text:
                      "More text is available. Call read_file with the same path and offset " +
                      result.nextOffset +
                      ".",
                  },
                ],
          structuredContent: {
            text: result.text,
            nextOffset: result.nextOffset,
          },
        };
      },
    );
  },
};
