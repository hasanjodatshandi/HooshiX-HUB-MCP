import { createHash } from "node:crypto";
import { MAX_EDIT_FILE_BYTES } from "./edit-file-rules.cjs";
import { parseWriteFileInput } from "./write-file-rules.cjs";

export const MAX_PATCH_FILES = 8;
export type ProjectPatch =
  | { path: string; type: "replace"; find: string; text: string }
  | { path: string; type: "append"; at: "start" | "end"; text: string };

// Validate patch requests identically at the hub and on the device.
export function parseProjectPatch(value: unknown): ProjectPatch | undefined {
  if (!value || typeof value !== "object") return;
  const raw = value as Record<string, unknown>;
  const parsed = parseWriteFileInput(raw);
  if (!parsed) return;
  if (
    raw.type === "replace" &&
    typeof raw.find === "string" &&
    raw.find !== "" &&
    raw.find !== parsed.text &&
    Object.keys(raw).length === 4 &&
    parseWriteFileInput({ path: parsed.path, text: raw.find })
  )
    return {
      type: "replace",
      path: parsed.path,
      find: raw.find,
      text: parsed.text,
    };
  if (
    raw.type === "append" &&
    (raw.at === "start" || raw.at === "end") &&
    parsed.text !== "" &&
    Object.keys(raw).length === 4
  )
    return { type: "append", path: parsed.path, at: raw.at, text: parsed.text };
}

export function parseProjectPatches(
  value: unknown,
): ProjectPatch[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_PATCH_FILES)
    return;
  const parsed: ProjectPatch[] = [],
    seen = new Set<string>();
  for (const raw of value) {
    const patch = parseProjectPatch(raw);
    if (!patch) return;
    const key = patch.path.normalize("NFC").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parsed.push(patch);
  }
  return parsed;
}

export function patchDigest(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Calculate a replacement or insertion without opening or writing any file.
export function planProjectPatch(
  current: string,
  patch: ProjectPatch,
  expected?: string,
) {
  if (
    !parseWriteFileInput(
      { path: patch.path, text: current },
      MAX_EDIT_FILE_BYTES,
    )
  )
    return { error: "file_unavailable" } as const;
  const before = patchDigest(current);
  if (expected !== undefined && before !== expected)
    return { error: "file_changed" } as const;
  const bom = current.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = current.slice(bom.length);
  let index: number,
    removed = "";
  if (patch.type === "replace") {
    index = content.indexOf(patch.find);
    if (index < 0) return { error: "no_match" } as const;
    if (content.indexOf(patch.find, index + 1) >= 0)
      return { error: "multiple_matches" } as const;
    removed = patch.find;
  } else {
    index = patch.at === "start" ? 0 : content.length;
  }
  const text =
    bom +
    content.slice(0, index) +
    patch.text +
    content.slice(index + removed.length);
  if (!parseWriteFileInput({ path: patch.path, text }, MAX_EDIT_FILE_BYTES))
    return { error: "file_too_large_or_invalid" } as const;
  return {
    text,
    before,
    after: patchDigest(text),
    line: content.slice(0, index).split("\n").length,
    beforeBytes: Buffer.byteLength(current),
    afterBytes: Buffer.byteLength(text),
  };
}
