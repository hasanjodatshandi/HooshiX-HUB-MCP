import { LARGE_FILE_IO_TIMEOUT_MS } from "../extension/write-file-rules.cjs";
import { readFileOperation } from "./tools/files/file-device-operation.js";
import { parseTerminalText } from "../extension/terminal.cjs";
import type {
  ListFilesInput,
  ListFilesResult,
} from "../extension/list-files-rules.cjs";
import { listFilesOperation } from "./tools/files/list-files-operation.js";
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
  enableTerminalLs?: boolean;
  jobStore?: DeviceJobStore;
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
    enableTerminalLs = false,
    jobStore,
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
    enableTerminalLs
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

  const server = createServer(
    createDeviceRequestHandler({
      now,
      heartbeatTtl,
      freshStatusMs,
      jobs,
      verifyPairToken,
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
    ...(enableTerminalLs
      ? {
          async runTerminalLs(account: string, input: unknown) {
            const parsed = parseTerminalText(input);
            if (!parsed) return { error: "invalid_input" } as const;
            const list = listFilesOperation({ path: "." });
            return runDeviceOperation<
              ListFilesResult | { error: "unsupported_command" }
            >(account, {
              ...list,
              name: "terminal_command",
              input: parsed,
              parseResult(reply) {
                if (
                  reply &&
                  typeof reply === "object" &&
                  "error" in reply &&
                  reply.error === "unsupported_command"
                )
                  return { error: "unsupported_command" };
                return list.parseResult(reply);
              },
            });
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
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
