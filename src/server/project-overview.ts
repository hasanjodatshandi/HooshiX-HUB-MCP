import type { EntityManager } from "@mikro-orm/sql";
import { createProjectOverview } from "./projects/application/overview.js";
import { overviewRepository } from "./projects/infrastructure/orm/read-repositories.js";

export function projectOverview(em: EntityManager) {
  return createProjectOverview(overviewRepository(() => em));
}
