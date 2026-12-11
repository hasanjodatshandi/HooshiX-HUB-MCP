import { openRunnerLedger } from "./background-runner-ledger.js";
import { createRunnerHttp } from "./background-runner-http.js";
import { LARGE_FILE_IO_TIMEOUT_MS } from "../extension/write-file-rules.cjs";
import { readFileOperation } from "./tools/files/file-device-operation.js";
import { readProjectLinesOperation } from "./tools/files/project-line-operation.js";
import { readProjectImportsOperation, readProjectBatchOperation } from "./tools/files/project-read-operations.js";
import { copyExecutionMs, pathApprovalMs, parseProjectPathInput, parseProjectPathResult, projectPathJobName, type ProjectPathKind } from "../extension/project-path-rules.cjs";
import { createProjectPatchService } from "./tools/files/project-patch-service.js";
import { parseTerminalRequest, parseReviewedTerminalResult, terminalJobName } from "../extension/terminal.cjs";
import type {
  ListFilesInput,
  ListFilesResult,
} from "../extension/list-files-rules.cjs";
import { listFilesOperation } from "./tools/files/list-files-operation.js";
import { projectDiscoveryOperation } from "./tools/files/project-discovery.js";
import type { DiscoveryInput } from "../extension/project-discovery-rules.cjs";
import { deleteFileOperation } from "./tools/files/delete-file-operation.js";
import { editFileOperation } from "./tools/files/edit-file-operation.js";
import type { EditFileInput } from "../extension/edit-file-rules.cjs";
import {
  writeFileOperation,
  type TransferredWriteSource,
} from "./tools/files/write-file-operation.js";
import { backgroundOperations } from "./job-operations.js";
export type DeviceState = "offline" | "ready" | "unreachable";
export type Device = {
  account: string;
  keyHash: string;
  lastSeen: number | undefined;
};
type HubOptions = {
  now?: () => number;
  enableFileReads?: boolean;
  enableFileWrites?: boolean;
  enableFileEdits?: boolean;
  enableFileDeletes?: boolean;
  enableFileListings?: boolean;
  enableTerminal?: boolean;
  jobStore?: DeviceJobStore;
  backgroundRunnerDb?: string;
  skipProjectFileConfirmation?: boolean;
  projectExecution?: Pick<
    ReturnType<typeof projectWorkspaceBindings>,
    "get" | "canExecute"
  >;
  bindProjectFolder?: import("./project-device-binding.js").BindDeviceProject;
  confirmProjectFolder?: import("./project-device-binding.js").BindDeviceProject;
  listDeviceProjects?: import("./project-device-binding.js").ListDeviceProjects;
  deviceProjectMemories?: import("./project-device-binding.js").DeviceProjectMemories;
  heartbeatTtl?: number;
  freshStatusMs?: number;
  verifyPairToken?: (token: string) => Promise<string | null>;
  deviceStore?: DeviceStore;
  isAccountActive?: (id: string) => boolean;
};

import { randomBytes } from "node:crypto";
import type { DeviceJobStore } from "./device-job-store.js";
import {
  createDeviceJobs,
  type DeviceOperation,
  type DeviceJobResult,
} from "./device-jobs.js";
import { createServer } from "node:http";
import { createDeviceRequestHandler } from "./device-routes.js";
import { projectDeviceId } from "./project-device-binding.js";
import type { projectWorkspaceBindings } from "./project-workspaces.js";
import { digest, type DeviceStore } from "./device-store.js";
import type { AddressInfo } from "node:net";

const newToken = () => randomBytes(32).toString("base64url");

const initialCounters = {
  enrolled: 0,
  polls: 0,
  statusCalls: 0,
  heartbeatReady: 0,
  staleHeartbeats: 0,
  offlineReplies: 0,
  unauthorizedPolls: 0,
};
export type HubCounters = typeof initialCounters;

export function createHub(
  accounts: Record<string, string>,
  {
    now = Date.now,
    enableFileReads = false,
    enableFileWrites = false,
    enableFileEdits = false,
    enableFileDeletes = false,
    enableFileListings = false,
    enableTerminal = false,
    jobStore,
    backgroundRunnerDb,
    bindProjectFolder,
    confirmProjectFolder,
    listDeviceProjects,
    deviceProjectMemories,
    projectExecution,
    skipProjectFileConfirmation = false,
    heartbeatTtl = 18000,
    freshStatusMs = 6500,
    verifyPairToken,
    deviceStore,
    isAccountActive,
  }: HubOptions = {},
) {
  const members = new Map(
    Object.entries(accounts).map(([id, token]) => [token, id]),
  );
  const ownerIds = new Set(members.values());
  const canAccess = isAccountActive ?? ((id: string) => ownerIds.has(id));
  const statusTokens = new Map(Object.entries(accounts));
  const devices = new Map<string, Device>();
  const byToken = new Map<string, Device>();
  // Restore registered devices, but wait for a fresh heartbeat after restart.
  for (const [account, keyHash] of deviceStore?.entries() ?? []) {
    if (
      (!isAccountActive && !ownerIds.has(account)) ||
      devices.has(account) ||
      byToken.has(keyHash)
    )
      throw new Error("Invalid saved device");
    const device = { account, keyHash, lastSeen: undefined };
    devices.set(account, device);
    byToken.set(keyHash, device);
  }
  const counts = { ...initialCounters };
  const jobs =
    enableFileReads ||
    enableFileWrites ||
    enableFileEdits ||
    enableFileDeletes ||
    enableFileListings ||
    enableTerminal
      ? createDeviceJobs(now, jobStore)
      : undefined;
  function activeDevice(account: string) {
    const device = devices.get(account);
    return canAccess(account) &&
      device &&
      device.lastSeen !== undefined &&
      device.lastSeen + heartbeatTtl > now()
      ? device
      : undefined;
  }

  async function runDeviceOperation<R extends DeviceJobResult>(
    account: string,
    operation: DeviceOperation<R>,
    timeoutMs?: number,
  ) {
    const device = activeDevice(account);
    if (!device || !jobs) return { error: "device_unavailable" } as const;
    const result = await jobs.run(
      device.keyHash,
      operation,
      account,
      timeoutMs,
    );
    if (!canAccess(account) || devices.get(account) !== device)
      return { error: "device_unavailable" } as const;
    return result;
  }

  const projectPatchService: Partial<ReturnType<typeof createProjectPatchService>> =
    projectExecution && enableFileEdits && enableFileReads
    ? createProjectPatchService({
        now,
        getGrant(account, projectId) {
          const binding = projectExecution.get(account, projectId);
          const device = activeDevice(account);
          if (!binding || !projectExecution.canExecute(account, binding))
            return { error: "project_execution_required" } as const;
          if (!device || projectDeviceId(device.keyHash) !== binding.deviceBindingId)
            return { error: "device_unavailable" } as const;
          return { projectId, folderGrantId: binding.folderGrantId, deviceBindingId: binding.deviceBindingId };
        },
        dispatch: runDeviceOperation,
        approvalReady(account) {
          const device = activeDevice(account);
          return !!device && jobs?.patchReady(device.keyHash) === true;
        },
      })
    : {};

  function remove(device: Device) {
    jobs?.cancel(device.keyHash);
    devices.delete(device.account);
    byToken.delete(device.keyHash);
  }

  // Store the new key fingerprint, replace any existing device for this account, and return the key to the extension.
  function enroll(account: string, requestedKey?: string) {
    const token = requestedKey ?? newToken();
    const keyHash = digest(token);
    const old = devices.get(account);
    deviceStore?.set(account, keyHash);
    if (old) remove(old);
    const device = { account, keyHash, lastSeen: undefined };
    devices.set(account, device);
    byToken.set(keyHash, device);
    counts.enrolled++;
    return { deviceToken: token };
  }

  const runnerProjectGrant = (account:string, key:string, projectId:string) => {
    const binding = projectExecution?.get(account,projectId);
    return binding && projectDeviceId(key) === binding.deviceBindingId &&
      projectExecution?.canExecute(account,binding) ? binding.folderGrantId : undefined;
  };
  const runnerLedger = backgroundRunnerDb
    ? openRunnerLedger(
        backgroundRunnerDb,
        (account, deviceKeyHash) =>
          canAccess(account) && devices.get(account)?.keyHash === deviceKeyHash,
        (account,key,input) => runnerProjectGrant(account,key,input.projectId) === input.folderGrantId,
      )
    : undefined;
  const runnerRoute = runnerLedger
    ? createRunnerHttp(runnerLedger, (key) => {
        const device = byToken.get(digest(key));
        return device && canAccess(device.account)
          ? { account: device.account, device: device.keyHash }
          : undefined;
      })
    : undefined;
  const server = createServer(
    createDeviceRequestHandler({
      ...(runnerRoute ? { runnerRoute } : {}),
      now,
      heartbeatTtl,
      freshStatusMs,
      jobs,
      verifyPairToken,
      ...(bindProjectFolder ? { bindProjectFolder } : {}),
      ...(confirmProjectFolder ? { confirmProjectFolder } : {}),
      ...(listDeviceProjects ? { listDeviceProjects } : {}),
      ...(deviceProjectMemories ? { deviceProjectMemories } : {}),
      canAccess,
      members,
      devices,
      byToken,
      counts,
      enroll,
      disconnect(device) {
        deviceStore?.set(device.account, null);
        remove(device);
      },
    }),
  );
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return {
    localOrigin() {
      const address = server.address();
      return address && typeof address !== "string"
        ? "http://127.0.0.1:" + address.port
        : undefined;
    },
    statusCredential(account: string) {
      if (!canAccess(account)) return undefined;
      let token = statusTokens.get(account);
      if (!token) {
        token = newToken();
        members.set(token, account);
        statusTokens.set(account, token);
      }
      return token;
    },
    ...(enableFileReads
      ? {
          readDeviceFile(
            account: string,
            path: string,
            offset: number,
            chunkBytes: number,
          ) {
            return runDeviceOperation(
              account,
              readFileOperation(path, offset, chunkBytes),
            );
          },
        }
      : {}),
    projectScopedFiles: !!projectExecution,
    ...projectPatchService,
    ...(projectExecution ? {
      projectPathEnabled(kind: ProjectPathKind) {
        if (kind === "rmdir" || kind === "rmdir_tree") return enableFileDeletes;
        if (kind === "mkdir") return enableFileWrites;
        if (kind === "copy_file") return enableFileReads && enableFileWrites;
        return enableFileWrites && enableFileDeletes;
      },
      async runProjectPathOperation(account: string, projectId: string, raw: unknown) {
        // Long-copy receipts are isolated by authenticated account and project.
        const copyOwner = JSON.stringify(["project-copy", account, projectId]);
        if (raw && typeof raw === "object" && "jobId" in raw) {
          const binding = projectExecution.get(account, projectId);
          if (!enableFileReads || !enableFileWrites || !canAccess(account) ||
              !binding || !projectExecution.canExecute(account, binding))
            return { error: "project_execution_required" } as const;
          if (typeof raw.jobId !== "string") return { error: "invalid_input" } as const;
          const state = jobs?.result(copyOwner, raw.jobId);
          if (!state || state.operation !== projectPathJobName) return { error: "job_not_found" } as const;
          if ("result" in state)
            return parseProjectPathResult(state.result) ?? { error: "path_outcome_unknown" } as const;
          return { jobId: raw.jobId, status: state.status };
        }
        const input = parseProjectPathInput(raw);
        if (!input) return { error: "invalid_input" } as const;
        const enabled = (input.kind === "rmdir" || input.kind === "rmdir_tree") ? enableFileDeletes
          : enableFileWrites && (input.kind === "mkdir" ||
            (input.kind === "copy_file" ? enableFileReads : enableFileDeletes));
        if (!enabled) return { error: "project_execution_required" } as const;
        const binding = projectExecution.get(account, projectId);
        if (!binding || !projectExecution.canExecute(account, binding))
          return { error: "project_execution_required" } as const;
        const device = activeDevice(account);
        if (!device || projectDeviceId(device.keyHash) !== binding.deviceBindingId || !jobs?.pathReady(device.keyHash))
          return { error: "device_unavailable" } as const;
        const operation = {
          name: projectPathJobName,
          input: { ...input, projectId, folderGrantId: binding.folderGrantId, expiresAt: now() + pathApprovalMs },
          journalInput: { projectId },
          parseResult: parseProjectPathResult,
        };
        if (input.kind === "copy_file") {
          const receipt = jobs.submit(copyOwner, device.keyHash, operation, pathApprovalMs + copyExecutionMs + 15_000);
          return receipt ? { jobId: receipt.jobId, status: receipt.status }
            : { error: "device_unavailable" } as const;
        }
        const result = await runDeviceOperation(account, operation, 60_000);
        return "error" in result && result.error === "device_unavailable"
          ? { error: "path_outcome_unknown" } as const : result;
      },
    } : {}),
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
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (
              !device ||
              projectDeviceId(device.keyHash) !== binding.deviceBindingId
            )
              return { error: "device_unavailable" } as const;
            const grant = { projectId, folderGrantId: binding.folderGrantId };
            const result = followImports
              ? await runDeviceOperation(account, readProjectImportsOperation(grant, path, offset, chunkBytes, lines))
              : lines
              ? await runDeviceOperation(account, readProjectLinesOperation(grant, path, lines, chunkBytes))
              : await runDeviceOperation(account, {
                  ...readFileOperation(path, offset, chunkBytes),
                  name: "project_read_file",
                  input: { ...grant, path, offset, chunkBytes },
                });
            // A newer selection must not receive results from an older local folder.
            if (!projectExecution.canExecute(account, binding))
              return { error: "project_execution_required" } as const;
            return result;
          },
          async readProjectFiles(account: string, projectId: string, paths: string[], chunkBytes: number, readFull = false) {
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (!device || projectDeviceId(device.keyHash) !== binding.deviceBindingId)
              return { error: "device_unavailable" } as const;
            const result = await runDeviceOperation(account, readProjectBatchOperation(
              { projectId, folderGrantId: binding.folderGrantId }, paths, chunkBytes, readFull,
            ));
            return projectExecution.canExecute(account, binding) ? result : { error: "project_execution_required" } as const;
          },
        }
      : {}),
    ...(projectExecution && enableFileListings
      ? {
          async discoverProjectFiles(account: string, projectId: string, input: DiscoveryInput) {
            if (input.mode === "search" && !enableFileReads)
              return { error: "project_execution_required" } as const;
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
              return { error: "project_execution_required" } as const;
            const device = activeDevice(account);
            if (!device || projectDeviceId(device.keyHash) !== binding.deviceBindingId)
              return { error: "device_unavailable" } as const;
            const result = await runDeviceOperation(
              account, projectDiscoveryOperation(input, projectId, binding.folderGrantId),
            );
            return projectExecution.canExecute(account, binding)
              ? result : { error: "project_execution_required" } as const;
          },
          async listProjectFiles(
            account: string,
            projectId: string,
            input: ListFilesInput,
          ) {
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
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
            return projectExecution.canExecute(account, binding)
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
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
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
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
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
            const binding = projectExecution.get(account, projectId);
            if (!binding || !projectExecution.canExecute(account, binding))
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
    ...(enableFileWrites
      ? {
          writeDeviceFile(account: string, path: string, text: string) {
            return runDeviceOperation(account, writeFileOperation(path, text));
          },
          writeTransferredDeviceFile(
            account: string,
            path: string,
            text: string,
            source: TransferredWriteSource = "transfer",
          ) {
            return runDeviceOperation(
              account,
              writeFileOperation(path, text, source),
              LARGE_FILE_IO_TIMEOUT_MS + 30_000,
            );
          },
        }
      : {}),
    ...(enableFileEdits
      ? {
          editDeviceFile(account: string, input: EditFileInput) {
            return runDeviceOperation(account, editFileOperation(input));
          },
        }
      : {}),
    ...(enableFileDeletes
      ? {
          deleteDeviceFile(account: string, path: string) {
            return runDeviceOperation(
              account,
              deleteFileOperation(path, now() + 30_000),
              40_000,
            );
          },
        }
      : {}),
    ...(enableFileListings
      ? {
          listDeviceFiles(account: string, input: ListFilesInput) {
            return runDeviceOperation(account, listFilesOperation(input));
          },
        }
      : {}),
    ...(enableTerminal
      ? {
          async runTerminal(account: string, input: unknown) {
            const request = parseTerminalRequest(input);
            if (!request) return { error: "invalid_input" } as const;
            const device = activeDevice(account);
            if (!device || !jobs?.terminalReady(device.keyHash)) return { error: "terminal_client_not_ready" } as const;
            const binding=request.mode==="project" ? projectExecution?.get(account,request.projectId) : undefined;
            if(request.mode==="project" && (!binding || !projectExecution?.canExecute(account,binding)
              || binding.deviceBindingId!==projectDeviceId(device.keyHash))) return {error:"project_execution_required"} as const;
            return runDeviceOperation(
              account,
              {
                name: terminalJobName,
                input: { request, expiresAt: now() + 30_000, ...(binding?{folderGrantId:binding.folderGrantId}:{}) },
                journalInput: { mode: request.mode },
                parseResult: parseReviewedTerminalResult,
              },
              45_000,
            );
          },
        }
      : {}),
    ...(jobs
      ? {
          submitBackgroundJob(account: string, operation: DeviceOperation) {
            if (!backgroundOperations.has(operation.name)) return undefined;
            const device = activeDevice(account);
            return device
              ? jobs.submit(account, device.keyHash, operation)
              : undefined;
          },
          backgroundJobResult(account: string, jobId: string) {
            return canAccess(account) ? jobs.result(account, jobId) : undefined;
          },
          readyBackgroundJobs(account: string) {
            return canAccess(account) ? jobs.ready(account) : [];
          },
        }
      : {}),
    ...(runnerLedger
      ? {
          runnerJobs: {
            projectProfilesEnabled: Boolean(projectExecution),
            submitProject(account:string, requestId:string, projectId:string) {
              const device=devices.get(account);
              if (!device || !canAccess(account)) return;
              const folderGrantId=runnerProjectGrant(account,device.keyHash,projectId);
              if (folderGrantId) return runnerLedger.submit(account,device.keyHash,requestId,"node_build_test_v1",{projectId,folderGrantId});
            },
            submit(account: string, requestId: string, operation: string) {
              const device = devices.get(account);
              return device && canAccess(account)
                ? runnerLedger.submit(
                    account,
                    device.keyHash,
                    requestId,
                    operation,
                  )
                : undefined;
            },
            cancel(account: string, id: string) {
              return canAccess(account)
                ? runnerLedger.cancel(account, id)
                : undefined;
            },
            result(account: string, id: string) {
              return canAccess(account)
                ? runnerLedger.result(account, id)
                : undefined;
            },
            list(account: string, limit: number, beforeJobId?: string) {
              return canAccess(account) ? runnerLedger.list(account, limit, beforeJobId) : undefined;
            },
            logs(account: string, id: string, limit: number) {
              return canAccess(account) ? runnerLedger.logs(account, id, limit) : undefined;
            },
          },
        }
      : {}),
    diagnostics: () => ({
      ...counts,
      connected: [...devices.values()].filter(
        (d) => d.lastSeen !== undefined && d.lastSeen + heartbeatTtl > now(),
      ).length,
    }),
    listen: (port = 0) =>
      new Promise<string>((resolve) => {
        // Listen on loopback only; do not expose this port to the internet.
        server.listen(port, "127.0.0.1", () =>
          resolve("http://127.0.0.1:" + (server.address() as AddressInfo).port),
        );
      }),
    close: () => {
      jobs?.close();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => {
          runnerLedger?.close();
          return error ? reject(error) : resolve();
        }),
      );
    },
  };
}
