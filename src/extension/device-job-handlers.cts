/**
 * Registry for jobs the VS Code extension can run on this device.
 * The job loop passes requests here; this module selects an enabled handler
 * by operation name. To add a job, implement its handler in its own file,
 * import it here, and add it to the handlers array. Do not edit the job loop.
 */
import {
  projectWriteDeviceJob,
  type ProjectWriteRequest,
  type ProjectWritePermission,
} from "./project-file-job.cjs";
import {
  projectEditDeviceJob,
  projectListDeviceJob,
} from "./project-directory-edit-jobs.cjs";
import {
  projectDeleteDeviceJob,
  type ProjectDeleteRequest,
} from "./project-delete-job.cjs";
import {
  projectReadDeviceJob,
  projectLineReadDeviceJob,
  projectImportReadDeviceJob,
  projectBatchReadDeviceJob,
  projectFullBatchReadDeviceJob,
  type ProjectReadRequest,
} from "./project-read-job.cjs";
import { projectDiscoveryDeviceJob } from "./project-discovery.cjs";
import {
  projectPatchPreviewJob,
  projectPatchApplyJob,
} from "./project-patch-jobs.cjs";
import { projectPathDeviceJob } from "./project-path-jobs.cjs";
import type { ProjectPathRequest } from "../shared/project-path-rules.cjs";
import { terminalRunDeviceJob } from "./terminal.cjs";
import { listFilesDeviceJob } from "./directory-lister.cjs";
import { deleteFileDeviceJob } from "./file-deleter.cjs";
import { editFileDeviceJob } from "./file-editor.cjs";
import { readFileDeviceJob } from "./file-reader.cjs";
import {
  writeFileDeviceJob,
  writeTransferredFileDeviceJob,
} from "./file-writer.cjs";

export type DeviceJob = {
  id: string;
  operation: { name: string; input: unknown };
};
export type DeviceJobContext = {
  workFolder: string | undefined;
  log(line: string): void;
  nonInteractiveSudo?: boolean;
  requestSudoPassword?: () => Promise<string | undefined>;
  canWrite?: () => boolean;
  resolveProjectRead?: (
    request: ProjectReadRequest,
  ) => Promise<string | undefined>;
  approveProjectDelete?: (
    request: ProjectDeleteRequest,
  ) => Promise<ProjectWritePermission | undefined>;
  approveProjectWrite?: (
    request: ProjectWriteRequest,
  ) => Promise<ProjectWritePermission | undefined>;
  approveProjectPath?: (
    request: ProjectPathRequest,
  ) => Promise<
    (ProjectWritePermission & { canContinue?: () => boolean }) | undefined
  >;
  hasUnsavedChanges?: (path: string) => boolean;
};
export type DeviceJobExecution = {
  result: Record<string, unknown>;
  delivery(stage: "sent" | "not_sent" | "unconfirmed"): void;
};
export type DeviceJobHandler = {
  name: string;
  enabled(context: DeviceJobContext): boolean;
  run(
    job: DeviceJob,
    context: DeviceJobContext,
  ): Promise<DeviceJobExecution | undefined>;
};

// Register each supported operation explicitly; a hub message cannot invoke arbitrary code.
const handlers: readonly DeviceJobHandler[] = [
  projectWriteDeviceJob,
  projectReadDeviceJob,
  projectLineReadDeviceJob,
  projectImportReadDeviceJob,
  projectBatchReadDeviceJob,
  projectFullBatchReadDeviceJob,
  projectListDeviceJob,
  projectDiscoveryDeviceJob,
  projectPatchPreviewJob,
  projectPatchApplyJob,
  projectEditDeviceJob,
  projectDeleteDeviceJob,
  readFileDeviceJob,
  writeFileDeviceJob,
  writeTransferredFileDeviceJob,
  editFileDeviceJob,
  deleteFileDeviceJob,
  listFilesDeviceJob,
  terminalRunDeviceJob,
  projectPathDeviceJob,
];

export function hasEnabledDeviceJobHandler(context: DeviceJobContext) {
  return handlers.some((handler) => handler.enabled(context));
}

export async function executeDeviceJob(
  job: DeviceJob,
  context: DeviceJobContext,
) {
  const handler = handlers.find(({ name }) => name === job.operation.name);
  return handler?.enabled(context) ? handler.run(job, context) : undefined;
}
