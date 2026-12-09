import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const pageSize = 10;
const maxExcerpt = 240;
export const projectSearchQueryMax = 240;
type Source = "all" | "memory" | "checkpoint";
type Field =
  | "title"
  | "content"
  | "summary"
  | "nextStep"
  | "decisions"
  | "blockers";
export type ProjectSearchInput = {
  projectId: string;
  query: string;
  source?: Source | undefined;
  cursor?: string | undefined;
};

type SearchRow = {
  source: Exclude<Source, "all">;
  id: string;
  at: number;
  a: string;
  b: string;
  c: string;
  d: string;
  revision: number | null;
};

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[\u0610-\u061A\u0640\u064B-\u065F\u0670]/g, "")
    .replace(/[\s\u200C]+/gu, " ");
}

function storedLines(value: string): string[] {
  return JSON.parse(value) as string[];
}

function findMatch(
  row: Pick<SearchRow, "source" | "a" | "b" | "c" | "d">,
  query: string,
) {
  const match = (field: Field, text: string) => {
    const index = normalize(text).indexOf(query);
    return index < 0 ? undefined : { field, text, index };
  };
  if (row.source === "memory")
    return match("title", row.a) ?? match("content", row.b);
  return (
    match("summary", row.a) ??
    match("nextStep", row.b) ??
    storedLines(row.c)
      .map((text) => match("decisions", text))
      .find(Boolean) ??
    storedLines(row.d)
      .map((text) => match("blockers", text))
      .find(Boolean)
  );
}

// Locate the matching text in the original spelling, even if normalization changed its length.
function excerpt(text: string, index: number) {
  const chars = Array.from(text);
  let min = 0;
  let max = chars.length;
  while (min < max) {
    const mid = Math.floor((min + max) / 2);
    if (normalize(chars.slice(0, mid + 1).join("")).length <= index)
      min = mid + 1;
    else max = mid;
  }
  const start = Math.max(0, min - 48);
  const end = Math.min(chars.length, start + maxExcerpt - 2);
  return (
    (start > 0 ? "…" : "") +
    chars.slice(start, end).join("") +
    (end < chars.length ? "…" : "")
  );
}

type Cursor = [string, number, Exclude<Source, "all">, string];

function decodeCursor(cursor: string, fingerprint: string): Cursor | undefined {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) return;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!Array.isArray(value) || value.length !== 4) return;
    const [key, at, source, id] = value as unknown[];
    if (
      key !== fingerprint ||
      typeof at !== "number" ||
      !Number.isSafeInteger(at) ||
      at < 0 ||
      (source !== "checkpoint" && source !== "memory") ||
      typeof id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(id)
    )
      return;
    return [fingerprint, at, source, id];
  } catch {
    return;
  }
}

export function projectSearch(db: DatabaseSync) {
  db.function(
    "hooshix_project_text_matches",
    { deterministic: true },
    (source, a, b, c, d, query) =>
      (source === "memory" || source === "checkpoint") &&
      typeof a === "string" &&
      typeof b === "string" &&
      typeof c === "string" &&
      typeof d === "string" &&
      typeof query === "string" &&
      findMatch({ source, a, b, c, d }, query)
        ? 1
        : 0,
  );
  const owns = db.prepare("SELECT 1 FROM projects WHERE owner = ? AND id = ?");
  const search = db.prepare(`
    SELECT source, id, at, a, b, c, d, revision FROM (
      SELECT 'memory' AS source, id, updated_at AS at, title AS a, content AS b, '' AS c, '' AS d, NULL AS revision
      FROM project_memories WHERE owner = :owner AND project_id = :projectId AND :source <> 'checkpoint'
      UNION ALL
      SELECT 'checkpoint' AS source, id, saved_at AS at, summary AS a, next_step AS b, decisions AS c, blockers AS d, revision
      FROM project_checkpoints WHERE owner = :owner AND project_id = :projectId AND :source <> 'memory'
    )
    WHERE (:at IS NULL OR (at, source, id) < (:at, :beforeSource, :beforeId))
      AND hooshix_project_text_matches(source, a, b, c, d, :query)
    ORDER BY at DESC, source DESC, id DESC
    LIMIT 11
  `);
  return (owner: string, input: ProjectSearchInput) => {
    if (!owns.get(owner, input.projectId))
      return { kind: "not_found" } as const;
    const query = normalize(input.query).trim();
    if (
      !query ||
      input.query.length > projectSearchQueryMax ||
      input.query.includes("\0")
    )
      return { kind: "invalid_input" } as const;
    const source = input.source ?? "all";
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([owner, input.projectId, source, query]))
      .digest("base64url");
    const cursor =
      input.cursor !== undefined
        ? decodeCursor(input.cursor, fingerprint)
        : undefined;
    if (input.cursor !== undefined && !cursor)
      return { kind: "invalid_cursor" } as const;
    const rows = search.all({
      owner,
      projectId: input.projectId,
      source,
      query,
      at: cursor?.[1] ?? null,
      beforeSource: cursor?.[2] ?? null,
      beforeId: cursor?.[3] ?? null,
    }) as SearchRow[];
    const page = rows.slice(0, pageSize);
    const hits = page.map((row) => {
      const match = findMatch(row, query)!;
      return {
        source: row.source,
        id: row.id,
        at: row.at,
        ...(row.source === "memory"
          ? { title: row.a }
          : { revision: row.revision }),
        field: match.field,
        excerpt: excerpt(match.text, match.index),
      };
    });
    const tail = page.at(-1);
    const nextCursor =
      tail && rows.length > pageSize
        ? Buffer.from(
            JSON.stringify([fingerprint, tail.at, tail.source, tail.id]),
          ).toString("base64url")
        : null;
    return { kind: "ok", hits, nextCursor } as const;
  };
}
