// Resolve names conservatively; a partial page cannot prove uniqueness.
export function matchProject<T extends { id: string; name: string }>(
  query: string,
  projects: T[],
  nextCursor: string | null,
) {
  if (nextCursor) return { kind: "ambiguous", choices: projects } as const;
  const exact = projects.filter(
    ({ name }) => name.trim().toLowerCase() === query.trim().toLowerCase(),
  );
  const choices = exact.length ? exact : projects;
  if (choices.length === 0) return { kind: "not_found" } as const;
  if (choices.length === 1)
    return { kind: "matched", project: choices[0]! } as const;
  return { kind: "ambiguous", choices } as const;
}
