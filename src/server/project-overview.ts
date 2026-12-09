import type { DatabaseSync } from "node:sqlite";

type OverviewRow = {
  id: string;
  name: string;
  updatedAt: number;
  checkpointId: string | null;
  summary: string | null;
  blockers: string | null;
  nextStep: string | null;
  savedAt: number | null;
};

const PAGE_SIZE = 10;

export function projectOverview(db: DatabaseSync) {
  const ownsCursor = db.prepare(
    "SELECT 1 FROM projects WHERE owner = ? AND id = ?",
  );
  // Page by immutable ID so update timestamps and checkpoint writes never reorder a traversal.
  const page = db.prepare(`
    WITH active_page AS MATERIALIZED (
      SELECT p.owner, p.id, p.name, p.updated_at
      FROM projects p
      WHERE p.owner = ? AND p.id > ?
        AND NOT EXISTS (
          SELECT 1 FROM project_archive a WHERE a.owner = p.owner AND a.project_id = p.id
        )
      ORDER BY p.id
      LIMIT ?
    )
    SELECT p.id, p.name, p.updated_at AS updatedAt, c.id AS checkpointId,
      c.summary, c.blockers, c.next_step AS nextStep, c.saved_at AS savedAt
    FROM active_page p
    LEFT JOIN project_checkpoints c
      ON c.owner = p.owner AND c.project_id = p.id
      AND c.revision = (
        SELECT latest.revision FROM project_checkpoints latest
        WHERE latest.owner = p.owner AND latest.project_id = p.id
        ORDER BY latest.revision DESC LIMIT 1
      )
    ORDER BY p.id
  `);

  return (owner: string, cursor = "") => {
    if (cursor && !ownsCursor.get(owner, cursor))
      return { kind: "invalid_input" } as const;
    const rows = page.all(owner, cursor, PAGE_SIZE + 1) as OverviewRow[];
    const projects = rows.slice(0, PAGE_SIZE).map((row) => ({
      id: row.id,
      name: row.name,
      updatedAt: row.updatedAt,
      checkpoint:
        row.checkpointId === null
          ? null
          : {
              id: row.checkpointId,
              summary: row.summary!,
              blockers: JSON.parse(row.blockers!) as string[],
              nextStep: row.nextStep!,
              savedAt: row.savedAt!,
            },
    }));
    return {
      kind: "ok",
      projects,
      nextCursor: rows.length > PAGE_SIZE ? projects[PAGE_SIZE - 1]!.id : null,
    } as const;
  };
}
