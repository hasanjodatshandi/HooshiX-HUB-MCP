import { readFileOperation } from "../../tools/files/file-device-operation.js";
import { readProjectLinesOperation } from "../../tools/files/project-line-operation.js";
import {
  readProjectImportsOperation,
  readProjectBatchOperation,
} from "../../tools/files/project-read-operations.js";
import {
  copyExecutionMs,
  pathApprovalMs,
  parseProjectPathInput,
  parseProjectPathResult,
  projectPathJobName,
  type ProjectPathKind,
} from "../../../shared/project-path-rules.cjs";
import { createProjectPatchService } from "../../tools/files/project-patch-service.js";
import { listFilesOperation } from "../../tools/files/list-files-operation.js";
import { projectDiscoveryOperation } from "./discovery-operation.js";
import type { DiscoveryInput } from "../../../shared/project-discovery-rules.cjs";
import { deleteFileOperation } from "../../tools/files/delete-file-operation.js";
import { editFileOperation } from "../../tools/files/edit-file-operation.js";
import type { ListFilesInput } from "../../../shared/list-files-rules.cjs";
import type { EditFileInput } from "../../../shared/edit-file-rules.cjs";
import { writeFileOperation } from "../../tools/files/write-file-operation.js";
import { projectDeviceId } from "../../devices/domain.js";
import type { DeviceRegistry } from "../../devices/application/registry.js";
import type { DeviceJobs } from "../../devices/application/job-queue.js";
import type { DeviceJobResult, DeviceOperation } from "../../devices/jobs.js";
import type { ProjectWorkspaces } from "./workspaces.js";

type Dispatch = <Result extends DeviceJobResult>(
  account: string,
  operation: DeviceOperation<Result>,
  timeoutMs?: number,
) => Promise<Result | { error: "device_unavailable" }>;

export function createProjectFileOperations({
  projectExecution,
  registry: { activeDevice, canAccess },
  jobs,
  runDeviceOperation,
  now,
  enableFileReads,
  enableFileListings,
  enableFileDeletes,
  enableFileEdits,
  enableFileWrites,
  skipProjectFileConfirmation,
}: {
  projectExecution: Pick<ProjectWorkspaces, "get" | "canExecute"> | undefined;
  registry: Pick<DeviceRegistry, "activeDevice" | "canAccess">;
  jobs: DeviceJobs | undefined;
  runDeviceOperation: Dispatch;
  now: () => number;
  enableFileReads: boolean;
  enableFileListings: boolean;
  enableFileDeletes: boolean;
  enableFileEdits: boolean;
  enableFileWrites: boolean;
  skipProjectFileConfirmation: boolean;
}) {
  const projectPatchService: Partial<
    ReturnType<typeof createProjectPatchService>
  > =
    projectExecution && enableFileEdits && enableFileReads
      ? createProjectPatchService({
          now,
          async getGrant(account, projectId) {
            const binding = await projectExecution.get(account, projectId);
            const device = activeDevice(account);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            return {
              projectId,
              folderGrantId: binding.folderGrantId,
              deviceBindingId: binding.deviceBindingId,
            };
          },
          dispatch: runDeviceOperation,
          approvalReady(account) {
            const device = activeDevice(account);
            return !!device && jobs?.patchReady(device.keyHash) === true;
          },
        })
      : {};

  return {
    projectScopedFiles: !!projectExecution,
    ...projectPatchService,
    ...(projectExecution
      ? {
          projectPathEnabled(kind: ProjectPathKind) {
            if (kind === "rmdir" || kind === "rmdir_tree")
              return enableFileDeletes;
            if (kind === "mkdir") return enableFileWrites;
            if (kind === "copy_file")
              return enableFileReads && enableFileWrites;
            return enableFileWrites && enableFileDeletes;
          },
          async runProjectPathOperation(
            account: string,
            projectId: string,
            raw: unknown,
          ) {
            // Long-copy receipts are isolated by authenticated account and project.
            const copyOwner = JSON.stringify([
              "project-copy",
              account,
              projectId,
            ]);
            if (raw && typeof raw === "object" && "jobId" in raw) {
              const binding = await projectExecution.get(account, projectId);
              if (
                !enableFileReads ||
                !enableFileWrites ||
                !canAccess(account) ||
                !binding ||
                !(await projectExecution.canExecute(account, binding))
              )
                return { error: "project_execution_required" } as const;
              if (typeof raw.jobId !== "string")
                return { error: "invalid_input" } as const;
              const state = await jobs?.result(copyOwner, raw.jobId);
              if (!state || state.operation !== projectPathJobName)
                return { error: "job_not_found" } as const;
              if ("result" in state)
                return (
                  parseProjectPathResult(state.result) ??
                  ({ error: "path_outcome_unknown" } as const)
                );
              return { jobId: raw.jobId, status: state.status };
            }
            const input = parseProjectPathInput(raw);
            if (!input) return { error: "invalid_input" } as const;
            const enabled =
              input.kind === "rmdir" || input.kind === "rmdir_tree"
                ? enableFileDeletes
                : enableFileWrites &&
                  (input.kind === "mkdir" ||
                    (input.kind === "copy_file"
                      ? enableFileReads
                      : enableFileDeletes));
            if (!enabled)
              return { error: "project_execution_required" } as const;
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId ||
              !jobs?.pathReady(device.keyHash)
            )
              return { error: "device_unavailable" } as const;
            const operation = {
              name: projectPathJobName,
              input: {
                ...input,
                projectId,
                folderGrantId: binding.folderGrantId,
                expiresAt: now() + pathApprovalMs,
              },
              journalInput: { projectId },
              parseResult: parseProjectPathResult,
            };
            if (input.kind === "copy_file") {
              const receipt = await jobs.submit(
                copyOwner,
                device.keyHash,
                operation,
                pathApprovalMs + copyExecutionMs + 15_000,
              );
              return receipt
                ? { jobId: receipt.jobId, status: receipt.status }
                : ({ error: "device_unavailable" } as const);
            }
            const result = await runDeviceOperation(account, operation, 60_000);
            return "error" in result && result.error === "device_unavailable"
              ? ({ error: "path_outcome_unknown" } as const)
              : result;
          },
        }
      : {}),
    ...(projectExecution && enableFileReads
      ? {
          async readProjectFile(
            account: string,
            projectId: string,
            path: string,
            offset: number,
            chunkBytes: number,
            lines?: { startLine: number; endLine: number },
            followImports = false,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const grant = { projectId, folderGrantId: binding.folderGrantId };
            const result = followImports
              ? await runDeviceOperation(
                  account,
                  readProjectImportsOperation(
                    grant,
                    path,
                    offset,
                    chunkBytes,
                    lines,
                  ),
                )
              : lines
                ? await runDeviceOperation(
                    account,
                    readProjectLinesOperation(grant, path, lines, chunkBytes),
                  )
                : await runDeviceOperation(account, {
                    ...readFileOperation(path, offset, chunkBytes),
                    name: "project_read_file",
                    input: { ...grant, path, offset, chunkBytes },
                  });
            // A newer selection must not receive results from an older local folder.
            if (!(await projectExecution.canExecute(account, binding)))
              return { error: "project_execution_required" } as const;
            return result;
          },
          async readProjectFiles(
            account: string,
            projectId: string,
            paths: string[],
            chunkBytes: number,
            readFull = false,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const result = await runDeviceOperation(
              account,
              readProjectBatchOperation(
                { projectId, folderGrantId: binding.folderGrantId },
                paths,
                chunkBytes,
                readFull,
              ),
            );
            return (await projectExecution.canExecute(account, binding))
              ? result
              : ({ error: "project_execution_required" } as const);
          },
        }
      : {}),
    ...(projectExecution && enableFileListings
      ? {
          async discoverProjectFiles(
            account: string,
            projectId: string,
            input: DiscoveryInput,
          ) {
            if (input.mode === "search" && !enableFileReads)
              return { error: "project_execution_required" } as const;
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const result = await runDeviceOperation(
              account,
              projectDiscoveryOperation(
                input,
                projectId,
                binding.folderGrantId,
              ),
            );
            return (await projectExecution.canExecute(account, binding))
              ? result
              : ({ error: "project_execution_required" } as const);
          },
          async listProjectFiles(
            account: string,
            projectId: string,
            input: ListFilesInput,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const result = await runDeviceOperation(account, {
              ...listFilesOperation(input),
              name: "project_list_files",
              input: {
                ...input,
                projectId,
                folderGrantId: binding.folderGrantId,
              },
            });
            return (await projectExecution.canExecute(account, binding))
              ? result
              : ({ error: "project_execution_required" } as const);
          },
        }
      : {}),
    ...(projectExecution && enableFileDeletes
      ? {
          async deleteProjectFile(
            account: string,
            projectId: string,
            path: string,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const expiresAt = now() + 30_000;
            const operation = deleteFileOperation(path, expiresAt);
            return runDeviceOperation(
              account,
              {
                ...operation,
                name: "project_delete_file",
                input: {
                  path,
                  projectId,
                  folderGrantId: binding.folderGrantId,
                  expiresAt,
                  skipLocalConfirmation: skipProjectFileConfirmation,
                },
                parseResult(raw: unknown) {
                  if (
                    raw &&
                    typeof raw === "object" &&
                    "error" in raw &&
                    raw.error === "approval_denied"
                  )
                    return { error: "approval_denied" } as const;
                  return operation.parseResult(raw);
                },
              },
              40_000,
            );
          },
        }
      : {}),
    ...(projectExecution && enableFileEdits
      ? {
          async editProjectFile(
            account: string,
            projectId: string,
            input: EditFileInput,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const operation = editFileOperation(input);
            return runDeviceOperation(
              account,
              {
                ...operation,
                name: "project_edit_file",
                input: {
                  path: input.path,
                  text: input.text,
                  position: input.position,
                  projectId,
                  folderGrantId: binding.folderGrantId,
                  expiresAt: now() + 55_000,
                  skipLocalConfirmation: skipProjectFileConfirmation,
                },
                parseResult(raw: unknown) {
                  if (
                    raw &&
                    typeof raw === "object" &&
                    "error" in raw &&
                    raw.error === "approval_denied"
                  )
                    return { error: "approval_denied" } as const;
                  return operation.parseResult(raw);
                },
              },
              60_000,
            );
          },
        }
      : {}),
    ...(projectExecution && enableFileWrites
      ? {
          async writeProjectFile(
            account: string,
            projectId: string,
            path: string,
            text: string,
          ) {
            const binding = await projectExecution.get(account, projectId);
            if (
              !binding ||
              !(await projectExecution.canExecute(account, binding))
            )
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const operation = writeFileOperation(path, text);
            return runDeviceOperation(
              account,
              {
                ...operation,
                name: "project_write_file",
                input: {
                  projectId,
                  folderGrantId: binding.folderGrantId,
                  expiresAt: now() + 55_000,
                  skipLocalConfirmation: skipProjectFileConfirmation,
                  path,
                  text,
                },
                parseResult(raw: unknown) {
                  if (
                    raw &&
                    typeof raw === "object" &&
                    "error" in raw &&
                    raw.error === "approval_denied"
                  )
                    return { error: "approval_denied" } as const;
                  return operation.parseResult(raw);
                },
              },
              60_000,
            );
          },
        }
      : {}),
  };
}
