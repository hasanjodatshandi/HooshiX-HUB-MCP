export type ProjectOverview = {
  id: string;
  name: string;
  updatedAt: number;
  checkpoint: {
    id: string;
    summary: string;
    blockers: string[];
    nextStep: string;
    savedAt: number;
  } | null;
};

export type OverviewRepository = {
  ownsCursor(owner: string, cursor: string): Promise<boolean>;
  readPage(
    owner: string,
    cursor: string,
    limit: number,
  ): Promise<ProjectOverview[]>;
};

const pageSize = 10;

export function createProjectOverview(repository: OverviewRepository) {
  return async (owner: string, cursor = "") => {
    if (cursor && !(await repository.ownsCursor(owner, cursor)))
      return { kind: "invalid_input" } as const;
    const rows = await repository.readPage(owner, cursor, pageSize + 1);
    const projects = rows.slice(0, pageSize);
    return {
      kind: "ok",
      projects,
      nextCursor: rows.length > pageSize ? projects.at(-1)!.id : null,
    } as const;
  };
}
