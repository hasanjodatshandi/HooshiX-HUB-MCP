import { z } from "zod/v4";
import { parseListFilesInput } from "../../../shared/list-files-rules.cjs";
import {
  discoveryCursor,
  discoveryErrors,
  discoveryOperation,
  discoveryPage,
  type DiscoveryInput,
} from "../../../shared/project-discovery-rules.cjs";
import type { DeviceOperation } from "../../devices/jobs.js";

const relativeFilePath = z
  .string()
  .refine((path) => path !== "." && !!parseListFilesInput({ path }));
const metadataEntry = z.strictObject({
  path: relativeFilePath,
  kind: z.enum(["file", "directory"]),
  size: z.int().nonnegative().optional(),
});
const matchEntry = z.strictObject({
  path: relativeFilePath,
  kind: z.literal("file"),
  line: z.int().positive().max(32768),
  excerpt: z.string().max(220),
});
const pageFields = {
  visited: z.int().min(0).max(500),
  skipped: z.int().min(0).max(524),
  truncated: z.boolean(),
  nextCursor: z.string().regex(discoveryCursor).nullable(),
};
const entryPage = z.strictObject({
  ...pageFields,
  entries: z.array(metadataEntry).max(discoveryPage),
});
const searchPage = z.strictObject({
  ...pageFields,
  entries: z.array(matchEntry).max(discoveryPage),
});
const errorResponse = z.strictObject({ error: z.enum(discoveryErrors) });
type Result =
  | z.infer<typeof entryPage>
  | z.infer<typeof searchPage>
  | z.infer<typeof errorResponse>;

export function projectDiscoveryOperation(
  input: DiscoveryInput,
  projectId: string,
  folderGrantId: string,
): DeviceOperation<Result> {
  const shape = input.mode === "search" ? searchPage : entryPage;
  const prefix = input.path === "." ? "" : input.path + "/";
  return {
    name: discoveryOperation,
    input: { ...input, projectId, folderGrantId },
    journalInput: {},
    parseResult(raw) {
      const error = errorResponse.safeParse(raw);
      if (error.success) return error.data;
      const parsed = shape.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.entries.some(({ path }) => !path.startsWith(prefix))
      )
        return;
      return parsed.data;
    },
  };
}
