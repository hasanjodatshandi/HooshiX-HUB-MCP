import { resolveRunnerWorkFolder } from "./runner/work-folder-grant.cjs";
export {
  runnerWorkFolderBinding,
  resolveRunnerWorkFolder,
} from "./runner/work-folder-grant.cjs";
import { join } from "node:path";
import { executeDeviceJob, type DeviceJob } from "./device-job-handlers.cjs";
import { createLocalProjectFolders } from "./project-folders.cjs";
import { resolveProjectMutation } from "./project-mutation-approval.cjs";
import { readRunnerGrants, runnerGrantFile } from "./runner/project-grants.cjs";

export function createRunnerFileExecutor(
  storage: string,
  current: () => boolean,
) {
  const grantFile = join(storage, runnerGrantFile);
  return async (job: DeviceJob, binding?: string) => {
    if (!job.operation.name.startsWith("project_")) {
      const work = await resolveRunnerWorkFolder(storage, binding);
      if (!work || !current())
        return {
          result: {
            error:
              job.operation.name === "list_files"
                ? "directory_unavailable"
                : "file_unavailable",
          },
          delivery() {},
        };
      return executeDeviceJob(job, {
        workFolder: work.root,
        canWrite: () => current() && work.current(),
        log() {},
      });
    }
    const snapshot = readRunnerGrants(grantFile);
    let candidate: unknown;
    try {
      candidate = snapshot && JSON.parse(snapshot)?.account;
    } catch {
      candidate = undefined;
    }
    const account =
      typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate)
        ? candidate
        : "";
    const folders = createLocalProjectFolders();
    folders.restore(account, snapshot);
    const isCurrent = () =>
      current() && readRunnerGrants(grantFile) === snapshot;
    const mutation = (request: Parameters<typeof resolveProjectMutation>[2]) =>
      resolveProjectMutation(
        folders,
        account,
        request,
        isCurrent,
        async () => true,
      );
    return executeDeviceJob(job, {
      workFolder: undefined,
      log() {},
      approveProjectDelete: mutation,
      approveProjectWrite: mutation,
      approveProjectPath: mutation,
      async resolveProjectRead({ projectId, folderGrantId }) {
        if (
          !isCurrent() ||
          !folders.canExecute(account, projectId, folderGrantId)
        )
          return undefined;
        const root = await folders.resolve(account, projectId, folderGrantId);
        return isCurrent() ? root : undefined;
      },
    });
  };
}
