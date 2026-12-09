import type { FileResult } from "./file-device-operation.js";

export function fileResult(result: FileResult) {
  if ("error" in result)
    return {
      isError: true,
      content: [{ type: "text" as const, text: result.error }],
    };
  return {
    content:
      result.nextOffset === null
        ? [{ type: "text" as const, text: result.text }]
        : [
            { type: "text" as const, text: result.text },
            {
              type: "text" as const,
              text:
                "More text is available. Call read_file with the same path and offset " +
                result.nextOffset +
                ".",
            },
          ],
    structuredContent: result,
  };
}
