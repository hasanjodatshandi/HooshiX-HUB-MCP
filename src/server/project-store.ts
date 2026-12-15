import { AsyncLocalStorage } from "node:async_hooks";
import { MikroORM, SqliteDriver, type EntityManager } from "@mikro-orm/sql";
import { createProjects } from "./projects/application/projects.js";
import { createProjectHistory } from "./projects/application/history.js";
import { createProjectLifecycle } from "./projects/application/lifecycle.js";
import { createProjectOverview } from "./projects/application/overview.js";
import { createProjectSearch } from "./projects/application/search.js";
import { createProjectRecords } from "./projects/application/records.js";
import {
  createProjectMutation,
  type ProjectTransaction,
} from "./projects/application/mutations.js";
import {
  createProjectWorkspaces,
  type ProjectWorkspaces,
} from "./projects/application/workspaces.js";
import type { ProjectServices } from "./projects/application/services.js";
import { projectEntities } from "./projects/infrastructure/orm/entities.js";
import { ormProjectMemories } from "./projects/infrastructure/orm/memories.js";
import {
  lifecycleRepository,
  mutationRepository,
  projectRepository,
  workspaceRepository,
} from "./projects/infrastructure/orm/project-repositories.js";
import {
  historyRepository,
  recordsRepository,
} from "./projects/infrastructure/orm/records-repository.js";
import {
  overviewRepository,
  searchRepository,
} from "./projects/infrastructure/orm/read-repositories.js";
import { ProjectSqliteDialect } from "./projects/infrastructure/orm/sqlite-dialect.js";
import { migrateProjects } from "./projects/infrastructure/sqlite/migrations.js";

export type { Project } from "./projects/domain.js";
const ownerTables = [
  "project_task_archive",
  "project_tasks",
  "project_checkpoints",
  "project_memories",
  "project_workspaces",
  "project_archive",
  "project_mutations",
  "project_delete_receipts",
  "project_retired_create_requests",
  "projects",
] as const;
type ProjectOwnerTables = Record<
  (typeof ownerTables)[number],
  { owner: string }
>;

export async function openProjectStore(
  path: string,
  now = Date.now,
): Promise<
  ProjectServices & {
    workspaces: ProjectWorkspaces;
    purgeAccount(owner: string): Promise<void>;
    close(): Promise<void>;
  }
> {
  const orm = new MikroORM<SqliteDriver>({
    driver: SqliteDriver,
    dbName: path,
    driverOptions: new ProjectSqliteDialect(path),
    entities: [...projectEntities],
    ensureDatabase: false,
  });
  const scope = new AsyncLocalStorage<EntityManager>();
  const manager = () => scope.getStore() ?? orm.em.fork();
  const transaction: ProjectTransaction = (action) =>
    orm.em.fork().transactional((em) => scope.run(em, action));
  try {
    await orm.em.fork().transactional(migrateProjects);
    const repository = projectRepository(manager);
    const mutate = createProjectMutation(
      mutationRepository(manager),
      transaction,
      now,
    );
    const repositoryRecords = recordsRepository(manager);
    const records = createProjectRecords(repositoryRecords, mutate);
    return {
      ...createProjects(repository, transaction, now),
      getContext(owner, id) {
        return transaction(async () => {
          const project = await repository.get(owner, id);
          return project
            ? { project, ...(await records.context(owner, id)) }
            : undefined;
        });
      },
      projectDevices: repositoryRecords.deviceAssociations,
      workspaces: createProjectWorkspaces(
        workspaceRepository(manager),
        transaction,
      ),
      memories: ormProjectMemories(orm.em, now),
      listOverview: createProjectOverview(overviewRepository(manager)),
      search: createProjectSearch(searchRepository(manager)),
      list: records.list,
      ...createProjectHistory(historyRepository(manager), mutate),
      ...createProjectLifecycle(lifecycleRepository(manager), transaction, now),
      upsertTask: records.upsert,
      saveCheckpoint: records.checkpoint,
      rename: records.rename,
      purgeAccount: (owner) =>
        transaction(async () => {
          const db = manager().getKysely<ProjectOwnerTables>();
          for (const table of ownerTables)
            await db.deleteFrom(table).where("owner", "=", owner).execute();
        }),
      close: () => orm.close(),
    };
  } catch (error) {
    await orm.close();
    throw error;
  }
}
