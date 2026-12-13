import type {
  ProjectWorkspaceBinding,
  ProjectWorkspaceMode,
} from "../domain.js";
import type { ProjectTransaction } from "./mutations.js";

export type WorkspaceRepository = {
  get(
    owner: string,
    projectId: string,
    deviceBindingId?: string,
  ): Promise<ProjectWorkspaceBinding | undefined>;
  list(owner: string, projectId: string): Promise<ProjectWorkspaceBinding[]>;
  ownsActiveProject(owner: string, projectId: string): Promise<boolean>;
  save(
    owner: string,
    binding: ProjectWorkspaceBinding,
    mode: ProjectWorkspaceMode,
  ): Promise<void>;
  remove(owner: string, binding: ProjectWorkspaceBinding): Promise<boolean>;
  confirmsBinding(
    owner: string,
    binding: ProjectWorkspaceBinding,
    mode: ProjectWorkspaceMode,
  ): Promise<boolean>;
};

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function createProjectWorkspaces(
  repository: WorkspaceRepository,
  write: ProjectTransaction,
) {
  return {
    get: repository.get,
    list: repository.list,
    async bind(
      owner: string,
      binding: ProjectWorkspaceBinding,
      mode: ProjectWorkspaceMode = "plan",
    ): Promise<boolean> {
      if (mode !== "plan" && mode !== "design" && mode !== "execute")
        return false;
      const { projectId, deviceBindingId, folderGrantId } = binding;
      if (
        ![projectId, deviceBindingId, folderGrantId].every((v) => uuid.test(v))
      )
        return false;
      return write(async () => {
        if (!(await repository.ownsActiveProject(owner, projectId)))
          return false;
        await repository.save(owner, binding, mode);
        return true;
      });
    },
    // An old disconnect or grant revocation must not remove a newer selection.
    async unbind(
      owner: string,
      binding: ProjectWorkspaceBinding,
    ): Promise<boolean> {
      return await repository.remove(owner, binding);
    },
    confirmsBinding: repository.confirmsBinding,
    async canExecute(
      owner: string,
      binding: ProjectWorkspaceBinding,
    ): Promise<boolean> {
      return (
        (await repository.ownsActiveProject(owner, binding.projectId)) &&
        (await repository.confirmsBinding(owner, binding, "execute"))
      );
    },
    async matches(
      owner: string,
      request: ProjectWorkspaceBinding,
    ): Promise<boolean> {
      const saved = await repository.get(
        owner,
        request.projectId,
        request.deviceBindingId,
      );
      return (
        !!saved &&
        saved.deviceBindingId === request.deviceBindingId &&
        saved.folderGrantId === request.folderGrantId
      );
    },
  };
}

export type ProjectWorkspaces = ReturnType<typeof createProjectWorkspaces>;
