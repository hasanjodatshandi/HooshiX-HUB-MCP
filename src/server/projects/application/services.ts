import type { Project } from "../domain.js";
import type { createProjectHistory } from "./history.js";
import type { createProjectLifecycle } from "./lifecycle.js";
import type { ProjectMemories } from "./memories.js";
import type { createProjectOverview } from "./overview.js";
import type { createProjects } from "./projects.js";
import type { createProjectRecords, ProjectContext } from "./records.js";
import type { createProjectSearch } from "./search.js";

export type ProjectDeviceAssociation = {
  projectId: string;
  deviceId: string;
  linked: boolean;
  createdHere: boolean;
};

type Records = ReturnType<typeof createProjectRecords>;

export type ProjectServices = ReturnType<typeof createProjects> &
  ReturnType<typeof createProjectHistory> &
  ReturnType<typeof createProjectLifecycle> & {
    getContext(
      owner: string,
      id: string,
    ): Promise<({ project: Project } & ProjectContext) | undefined>;
    projectDevices(
      owner: string,
      projectIds: string[],
    ): Promise<ProjectDeviceAssociation[]>;
    memories: ProjectMemories;
    list: Records["list"];
    listOverview: ReturnType<typeof createProjectOverview>;
    search: ReturnType<typeof createProjectSearch>;
    upsertTask: Records["upsert"];
    saveCheckpoint: Records["checkpoint"];
    rename: Records["rename"];
  };
