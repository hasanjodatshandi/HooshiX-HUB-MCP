import type { EntityManager } from "@mikro-orm/sql";
import type { OverviewRepository } from "../../application/overview.js";
import type {
  SearchDocument,
  SearchRepository,
} from "../../application/search.js";
import { projectExists, type Manager } from "./project-repositories.js";

type ProjectReadTables = {
  projects: { owner: string; id: string; name: string; updated_at: number };
  project_archive: { owner: string; project_id: string };
  project_memories: {
    owner: string;
    project_id: string;
    id: string;
    title: string;
    content: string;
    updated_at: number;
  };
  project_checkpoints: {
    owner: string;
    project_id: string;
    id: string;
    revision: number;
    summary: string;
    next_step: string;
    blockers: string;
    decisions: string;
    saved_at: number;
  };
};
export function overviewRepository(manager: Manager): OverviewRepository {
  return {
    ownsCursor: (owner, id) => projectExists(manager(), owner, id),
    async readPage(owner, cursor, limit) {
      const db = manager().getKysely<ProjectReadTables>();
      const active = db
        .selectFrom("projects as p")
        .leftJoin("project_archive as archive", (join) =>
          join
            .onRef("archive.owner", "=", "p.owner")
            .onRef("archive.project_id", "=", "p.id"),
        )
        .select(["p.id", "p.name", "p.updated_at", "p.owner"])
        .where("p.owner", "=", owner)
        .where("p.id", ">", cursor)
        .where("archive.project_id", "is", null)
        .orderBy("p.id")
        .limit(limit);
      const rows = await db
        .selectFrom(active.as("project"))
        .leftJoin("project_checkpoints as checkpoint", (join) =>
          join
            .onRef("checkpoint.owner", "=", "project.owner")
            .onRef("checkpoint.project_id", "=", "project.id")
            .on((eb) =>
              eb(
                "checkpoint.revision",
                "=",
                eb
                  .selectFrom("project_checkpoints as latest")
                  .select("latest.revision")
                  .whereRef("latest.owner", "=", "project.owner")
                  .whereRef("latest.project_id", "=", "project.id")
                  .orderBy("latest.revision", "desc")
                  .limit(1),
              ),
            ),
        )
        .select([
          "project.id",
          "project.name",
          "project.updated_at as updatedAt",
          "checkpoint.id as checkpointId",
          "checkpoint.summary",
          "checkpoint.blockers",
          "checkpoint.next_step as nextStep",
          "checkpoint.saved_at as savedAt",
        ])
        .orderBy("project.id")
        .execute();
      return rows.map(
        ({
          id,
          name,
          updatedAt,
          checkpointId,
          summary,
          blockers,
          nextStep,
          savedAt,
        }) => ({
          id,
          name,
          updatedAt,
          checkpoint:
            checkpointId === null
              ? null
              : {
                  id: checkpointId,
                  summary: summary!,
                  blockers: JSON.parse(blockers!) as string[],
                  nextStep: nextStep!,
                  savedAt: savedAt!,
                },
        }),
      );
    },
  };
}

export function searchRepository(manager: Manager): SearchRepository {
  return {
    ownsProject: (owner, id) => projectExists(manager(), owner, id),
    find({
      owner,
      projectId,
      source,
      query,
      at,
      beforeSource,
      beforeId,
      limit,
    }) {
      const db = manager().getKysely<ProjectReadTables>();
      const memory = db
        .selectFrom("project_memories")
        .select(["id", "updated_at as at", "title as a", "content as b"])
        .select(({ val }) => [
          val<SearchDocument["source"]>("memory").as("source"),
          val("").as("c"),
          val("").as("d"),
          val<number | null>(null).as("revision"),
        ])
        .where("owner", "=", owner)
        .where("project_id", "=", projectId);
      const history = db
        .selectFrom("project_checkpoints")
        // The column order must match the memory projection in UNION ALL.
        .select(["id", "saved_at as at", "summary as a", "next_step as b"])
        .select(({ val }) =>
          val<SearchDocument["source"]>("checkpoint").as("source"),
        )
        .select(["decisions as c", "blockers as d", "revision"])
        .where("owner", "=", owner)
        .where("project_id", "=", projectId);
      const documents =
        source === "memory"
          ? memory
          : source === "checkpoint"
            ? history
            : memory.unionAll(history);
      let page = db
        .selectFrom(documents.as("doc"))
        .selectAll()
        .where(
          ({ fn, val }) =>
            fn<number>("hooshix_project_text_matches", [
              "source",
              "a",
              "b",
              "c",
              "d",
              val(query),
            ]),
          "=",
          1,
        );
      if (at !== null && beforeSource !== null && beforeId !== null) {
        page = page.where(({ eb, and, or }) =>
          or([
            eb("at", "<", at),
            and([eb("at", "=", at), eb("source", "<", beforeSource)]),
            and([
              eb("at", "=", at),
              eb("source", "=", beforeSource),
              eb("id", "<", beforeId),
            ]),
          ]),
        );
      }
      return page
        .orderBy("at", "desc")
        .orderBy("source", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .execute();
    },
  };
}
