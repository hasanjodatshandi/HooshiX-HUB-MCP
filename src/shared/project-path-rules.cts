import { parseWriteFileInput } from "./write-file-rules.cjs";

export const copyExecutionMs = 30 * 60_000;
export const pathApprovalMs = 55_000;
export const projectPathJobName = "project_path_operation_v1";
export const projectPathKinds = [
  "mkdir",
  "copy_file",
  "move_file",
  "rename_file",
  "move_directory",
  "rmdir",
  "rmdir_tree",
] as const;
export type ProjectPathKind = (typeof projectPathKinds)[number];
export type ProjectPathInput = {
  kind: ProjectPathKind;
  path: string;
  to?: string;
};
export type ProjectPathRequest = ProjectPathInput & {
  projectId: string;
  folderGrantId: string;
  expiresAt: number;
};

export function parseProjectPathInput(
  value: unknown,
): ProjectPathInput | undefined {
  if (!value || typeof value !== "object") return;
  const raw = value as Record<string, unknown>;
  if (!projectPathKinds.includes(raw.kind as ProjectPathKind)) return;
  const kind = raw.kind as ProjectPathKind;
  const from = parseWriteFileInput({ path: raw.path, text: "" });
  if (!from) return;
  if (kind === "mkdir" || kind === "rmdir" || kind === "rmdir_tree")
    return raw.to === undefined ? { kind, path: from.path } : undefined;
  const to = parseWriteFileInput({ path: raw.to, text: "" });
  if (!to || from.path === to.path) return;
  if (
    kind === "rename_file" &&
    from.segments.slice(0, -1).join("/") !== to.segments.slice(0, -1).join("/")
  )
    return;
  if (kind === "move_directory" && to.path.startsWith(from.path + "/")) return;
  return { kind, path: from.path, to: to.path };
}

const errors = [
  "invalid_input",
  "approval_denied",
  "path_unavailable",
  "destination_exists",
  "directory_not_empty",
  "unsupported_platform",
  "source_changed",
  "path_outcome_unknown",
] as const;
type PathError = (typeof errors)[number];
export type ProjectPathResult = { applied: true } | { error: PathError };
export function parseProjectPathResult(
  result: unknown,
): ProjectPathResult | undefined {
  if (!result || typeof result !== "object") return;
  if ("error" in result && errors.includes(result.error as PathError))
    return { error: result.error as PathError };
  if ("applied" in result && result.applied === true && !("error" in result))
    return { applied: true };
}
