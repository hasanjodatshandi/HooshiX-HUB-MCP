import { createDeviceSidebarActions } from "./device-sidebar-actions.js";
import type { ProjectServices } from "./projects/application/services.js";
import { openRunnerLedger } from "./background-runner-ledger.js";
import { createRunnerHttp } from "./background-runner-http.js";
import { LARGE_FILE_IO_TIMEOUT_MS } from "../shared/write-file-rules.cjs";
import { readFileOperation } from "./tools/files/file-device-operation.js";
import {
  parseTerminalRequest,
  parseTerminalResult,
  terminalJobName,
} from "../shared/terminal.cjs";
import type {
  ListFilesInput,
  ListFilesResult,
} from "../shared/list-files-rules.cjs";
import { listFilesOperation } from "./tools/files/list-files-operation.js";
import { deleteFileOperation } from "./tools/files/delete-file-operation.js";
import { editFileOperation } from "./tools/files/edit-file-operation.js";
import type { EditFileInput } from "../shared/edit-file-rules.cjs";
import {
  writeFileOperation,
  type TransferredWriteSource,
} from "./tools/files/write-file-operation.js";
import { backgroundOperations } from "./job-operations.js";
import type { PairAuthorization } from "./pair-token.js";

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
  createBackgroundRunner?: CreateRunnerLedger;
  skipProjectFileConfirmation?: boolean;
  projectExecution?: Pick<ProjectWorkspaces, "get" | "canExecute"> &
    Partial<Pick<ProjectWorkspaces, "list">>;
  bindProjectFolder?: import("./project-device-binding.js").BindDeviceProject;
  confirmProjectFolder?: import("./project-device-binding.js").BindDeviceProject;
  listDeviceProjects?: import("./project-device-binding.js").ListDeviceProjects;
  sidebarProjects?: ProjectServices;
  deviceProjectMemories?: import("./project-device-binding.js").DeviceProjectMemories;
  heartbeatTtl?: number;
  freshStatusMs?: number;
  verifyPairToken?: (token: string) => Promise<PairAuthorization | null>;
  deviceStore?: DeviceStore;
  isAccountActive?: (id: string) => boolean;
  sessionGeneration?: (id: string) => number;
};

import { createProjectFileOperations } from "./projects/application/file-operations.js";
import type { DeviceJobStore } from "./devices/jobs.js";
import {
  createDeviceJobs,
  type DeviceOperation,
  type DeviceJobResult,
} from "./device-jobs.js";
import { createServer } from "node:http";
import { createDeviceRequestHandler } from "./device-routes.js";
import type { ProjectWorkspaces } from "./projects/application/workspaces.js";
import { digest, publicDeviceId, type DeviceStore } from "./devices/domain.js";
import { createDeviceRegistry } from "./devices/application/registry.js";
import type { CreateRunnerLedger } from "./runner/application/ledger.js";

export type { Device, DeviceState } from "./devices/domain.js";
export type { HubCounters } from "./devices/application/registry.js";
import type { AddressInfo } from "node:net";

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
    createBackgroundRunner,
    bindProjectFolder,
    confirmProjectFolder,
    listDeviceProjects,
    deviceProjectMemories,
    sidebarProjects,
    projectExecution,
    skipProjectFileConfirmation = false,
    heartbeatTtl = 18000,
    freshStatusMs = 6500,
    verifyPairToken,
    deviceStore,
    isAccountActive,
    sessionGeneration,
  }: HubOptions = {},
) {
  const registry = createDeviceRegistry(accounts, {
    now,
    heartbeatTtl,
    freshStatusMs,
    isAccountActive,
    deviceStore,
    ...(sessionGeneration ? { sessionGeneration } : {}),
    cancelJobs: (keyHash) => jobs?.cancel(keyHash),
  });
  const { activeDevice, canAccess } = registry;
  const jobs =
    enableFileReads ||
    enableFileWrites ||
    enableFileEdits ||
    enableFileDeletes ||
    enableFileListings ||
    enableTerminal
      ? createDeviceJobs(now, jobStore)
      : undefined;
  async function runDeviceOperation<R extends DeviceJobResult>(
    account: string,
    operation: DeviceOperation<R>,
    timeoutMs?: number,
    deviceId?: string,
  ) {
    const device = activeDevice(account, deviceId);
    if (!device || !jobs) return { error: "device_unavailable" } as const;
    const result = await jobs.run(
      device.keyHash,
      operation,
      account,
      timeoutMs,
    );
    if (!registry.isCurrent(device))
      return { error: "device_unavailable" } as const;
    return result;
  }

  function terminalTarget(account: string, raw: unknown) {
    if (!raw || typeof raw !== "object")
      return { ok: false, error: "invalid_input" } as const;
    const { device_id, ...command } = raw as Record<string, unknown>;
    const request = parseTerminalRequest(command);
    if (
      !request ||
      (device_id !== undefined &&
        (typeof device_id !== "string" ||
          !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(device_id)))
    )
      return { ok: false, error: "invalid_input" } as const;
    if (device_id === undefined && registry.listDevices(account).length > 1)
      return { ok: false, error: "device_selection_required" } as const;
    const device = activeDevice(account, device_id);
    return device
      ? ({ ok: true, device, deviceId: device_id, request } as const)
      : ({ ok: false, error: "device_unavailable" } as const);
  }

  const openRunner =
    createBackgroundRunner ??
    (backgroundRunnerDb
      ? (active: Parameters<CreateRunnerLedger>[0]) =>
          openRunnerLedger(backgroundRunnerDb, active)
      : undefined);
  let runnerStartup: ReturnType<CreateRunnerLedger> | undefined;
  const getRunnerLedger = () =>
    (runnerStartup ??= openRunner!(
      (account, keyHash) =>
        canAccess(account) && registry.ownsKey(account, keyHash),
    ));
  const runnerRoute = openRunner
    ? async (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
      ) =>
        createRunnerHttp(await getRunnerLedger(), (key) => {
          const device = registry.getByKeyHash(digest(key));
          return device && canAccess(device.account)
            ? { account: device.account, device: device.keyHash }
            : undefined;
        })(req, res)
    : undefined;
  const sidebar =
    sidebarProjects &&
    createDeviceSidebarActions(sidebarProjects, {
      async list(owner, device, source, cursor) {
        if (source === "runner")
          return openRunner
            ? (await getRunnerLedger()).list(owner, 25, cursor, device)
            : { jobs: [], nextBeforeJobId: null };
        const rows = (await jobs?.listBackground(owner, cursor, device)) ?? [];
        return {
          jobs: rows.slice(0, 25),
          nextBeforeJobId: rows.length > 25 ? (rows[24]?.jobId ?? null) : null,
        };
      },
      async delete(owner, device, source, id) {
        if (source === "runner")
          return (
            !!openRunner &&
            (await getRunnerLedger()).removeFinished(owner, id, device)
          );
        return (await jobs?.removeFinished(owner, id, device)) ?? false;
      },
    });
  const server = createServer(
    createDeviceRequestHandler({
      ...(runnerRoute
        ? {
            runnerRoute,
            identifyRunner: async (token: string) =>
              (await getRunnerLedger()).identify(token),
          }
        : {}),
      jobs,
      ...(sidebar ? { sidebar } : {}),
      verifyPairToken,
      ...(bindProjectFolder ? { bindProjectFolder } : {}),
      ...(confirmProjectFolder ? { confirmProjectFolder } : {}),
      ...(listDeviceProjects ? { listDeviceProjects } : {}),
      ...(deviceProjectMemories ? { deviceProjectMemories } : {}),
      registry,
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
    statusCredential: registry.statusCredential,
    listDevices(account: string) {
      return registry.listDevices(account).map(({ device_id, ...device }) => ({
        ...device,
        device_id: publicDeviceId(device_id),
      }));
    },
    resolveDeviceBindingId: registry.resolveBindingId,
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
    ...createProjectFileOperations({
      projectExecution,
      registry,
      jobs,
      runDeviceOperation,
      now,
      enableFileReads,
      enableFileListings,
      enableFileDeletes,
      enableFileEdits,
      enableFileWrites,
      skipProjectFileConfirmation,
    }),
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
            const target = terminalTarget(account, input);
            if (!target.ok) return { error: target.error };
            const { request } = target;
            return runDeviceOperation(
              account,
              {
                name: terminalJobName,
                input: {
                  command: request.command,
                  ...(request.cwd ? { cwd: request.cwd } : {}),
                  timeout_ms: request.timeoutMs,
                },
                journalInput: {},
                parseResult: parseTerminalResult,
              },
              request.timeoutMs + 10_000,
              target.deviceId,
            );
          },
        }
      : {}),
    ...(jobs && enableTerminal
      ? {
          submitBackgroundCommand(account: string, raw: unknown) {
            const target = terminalTarget(account, raw);
            if (!target.ok) return { error: target.error };
            const { request } = target;
            return jobs.submit(
              account,
              target.device.keyHash,
              {
                name: terminalJobName,
                input: {
                  command: request.command,
                  ...(request.cwd ? { cwd: request.cwd } : {}),
                  timeout_ms: request.timeoutMs,
                },
                journalInput: {},
                parseResult: parseTerminalResult,
              },
              request.timeoutMs + 10_000,
            );
          },
        }
      : {}),
    ...(jobs
      ? {
          submitBackgroundJob(
            account: string,
            operation: DeviceOperation,
            deviceId?: string,
          ) {
            if (!backgroundOperations.has(operation.name)) return undefined;
            const device = activeDevice(account, deviceId);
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
    ...(openRunner
      ? {
          runnerJobs: {
            async cancel(account: string, id: string) {
              return canAccess(account)
                ? (await getRunnerLedger()).cancel(account, id)
                : undefined;
            },
            async result(account: string, id: string) {
              return canAccess(account)
                ? (await getRunnerLedger()).result(account, id)
                : undefined;
            },
            async list(account: string, limit: number, beforeJobId?: string) {
              return canAccess(account)
                ? (await getRunnerLedger()).list(account, limit, beforeJobId)
                : undefined;
            },
            async logs(account: string, id: string, limit: number) {
              return canAccess(account)
                ? (await getRunnerLedger()).logs(account, id, limit)
                : undefined;
            },
          },
        }
      : {}),
    diagnostics: registry.diagnostics,
    async purgeAccount(account: string, drain: () => Promise<void>) {
      // The identity service removes admission before the Hub sees a deletion.
      if (canAccess(account)) throw new Error("Cannot purge an active account");
      registry.purgeAccount(account);
      // Cancel pending device work before waiting for already-authorized MCP calls.
      await jobs?.purgeAccount(account);
      await drain();
      await jobs?.purgeAccount(account);
      if (openRunner) await (await getRunnerLedger()).purgeAccount(account);
    },
    listen: async (port = 0) => {
      if (openRunner) await getRunnerLedger();
      return new Promise<string>((resolve) => {
        // Listen on loopback only; do not expose this port to the internet.
        server.listen(port, "127.0.0.1", () =>
          resolve("http://127.0.0.1:" + (server.address() as AddressInfo).port),
        );
      });
    },
    close: async () => {
      await jobs?.close();
      try {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      } finally {
        if (runnerStartup) await (await runnerStartup).close();
      }
    },
  };
}
