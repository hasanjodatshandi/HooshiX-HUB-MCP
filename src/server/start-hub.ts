import {
  accountAccess,
  isAccountId,
  readAllowedAccounts,
  withRevokedAccounts,
} from "./account-access.js";
import { attachIdentityAdmission } from "./identity-admission.js";
import {
  attachIssuerDiscovery,
  createIssuerRelay,
} from "./issuer-discovery.js";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRemoteJWKSet, customFetch } from "jose";
import { createHub } from "./hub.js";
import { isProjectPlanningMode } from "./tool-policy.js";
import { openDeviceStore } from "./devices/infrastructure/file-device-store.js";
import { openRunnerLedger } from "./background-runner-ledger.js";
import { openProjectStore } from "./project-store.js";
import { createPairTokenVerifier } from "./pair-token.js";
import { createMcpServer } from "../mcp-server.js";
import { parseHubConfig, defaultHubConfig } from "./hub-config.js";
import {
  pollAccountDeletions,
  sweepAccountDeletions,
} from "./account-deletions.js";
import { openSqliteRunnerLedger } from "./runner/infrastructure/sqlite-ledger.js";

const configFile = process.env.HOOSHIX_HUB_CONFIG_FILE;
const config = parseHubConfig(
  configFile
    ? JSON.parse(await readFile(configFile, "utf8"))
    : defaultHubConfig,
);
const { origin, issuer, resource } = config;
const clientId = config.deviceClientId;
// Public mode still requires a valid token for this realm and service.
const publicAccounts = process.env.HOOSHIX_PUBLIC_ACCOUNTS === "1";
const subjectFile = process.env.HOOSHIX_PILOT_SUBJECTS_FILE ?? "";
const subjects = publicAccounts ? [] : [...readAllowedAccounts(subjectFile)];
const nativeIdentityDirectory = process.env.HOOSHIX_NATIVE_AUTH_STATE_DIR;
if ((config.identityProvider === "native") !== Boolean(nativeIdentityDirectory))
  throw new Error(
    "Native identity requires the native provider and a dedicated state directory",
  );
const nativePolicy = nativeIdentityDirectory
  ? (
      await import("../native-auth/infrastructure/account-policy.js")
    ).openNativeAccountPolicy(nativeIdentityDirectory)
  : undefined;
const baseAccess =
  nativePolicy?.active ??
  (publicAccounts ? isAccountId : accountAccess(subjectFile));
const revokedFile = process.env.HOOSHIX_REVOKED_ACCOUNTS_FILE;
if (revokedFile) readAllowedAccounts(revokedFile);
const isAccountActive = revokedFile
  ? withRevokedAccounts(baseAccess, revokedFile)
  : baseAccess;
const issuerRequest = createIssuerRelay(
  origin,
  config.relayPort,
  nativePolicy !== undefined,
);
const keyPath = config.jwksPath;
const keys = createRemoteJWKSet(
  new URL("http://127.0.0.1:" + config.relayPort + keyPath),
  {
    [customFetch]: () => issuerRequest(keyPath),
  },
);
// Stop startup if the prepared device state file is missing.
const deviceStatePath = process.env.HOOSHIX_PILOT_DEVICE_STATE ?? "";
const runnerDatabase = join(dirname(deviceStatePath), "runner.sqlite");
const deviceStore = openDeviceStore(deviceStatePath, subjects, {
  isAccountActive,
});
// Keep project memory on private durable storage, separate from the job queue.
const projectStore = await openProjectStore(
  join(dirname(deviceStatePath), "projects.sqlite"),
);
// Only deployment configuration may choose a planning mode.
const projectWorkflowMode = process.env.HOOSHIX_PROJECT_WORKFLOW_MODE;
if (
  projectWorkflowMode !== undefined &&
  !isProjectPlanningMode(projectWorkflowMode)
)
  throw new Error("Unsupported project workflow mode. Use plan or design.");
const planning = projectWorkflowMode !== undefined;
const skipProjectFileConfirmation =
  process.env.HOOSHIX_SKIP_PROJECT_FILE_CONFIRMATION ?? "0";
if (skipProjectFileConfirmation !== "0" && skipProjectFileConfirmation !== "1")
  throw new Error("HOOSHIX_SKIP_PROJECT_FILE_CONFIRMATION must be 0 or 1.");
const enableOfflineAccess = process.env.HOOSHIX_MCP_OFFLINE_ACCESS === "1";
const enableFileReads = process.env.HOOSHIX_ENABLE_FILE_READS === "1";
const enableFileWrites =
  !planning && process.env.HOOSHIX_ENABLE_FILE_WRITES === "1";
const enableFileEdits =
  !planning && process.env.HOOSHIX_ENABLE_FILE_EDITS === "1";
const enableFileDeletes =
  !planning && process.env.HOOSHIX_ENABLE_FILE_DELETES === "1";
const enableFileListings = process.env.HOOSHIX_ENABLE_FILE_LISTINGS === "1";
// DO NOT CHANGE THIS CODE AT ALL WITHOUT MY PERMISSION
const enableTerminal = true; //!planning && process.env.HOOSHIX_ENABLE_TERMINAL === "1";
// DO NOT CHANGE THIS CODE AT ALL WITHOUT MY PERMISSION
const jobStore =
  enableFileReads ||
  enableFileWrites ||
  enableFileEdits ||
  enableFileDeletes ||
  enableFileListings ||
  enableTerminal
    ? await (
        await import("./devices/infrastructure/sqlite-job-store.js")
      ).openDeviceJobStore(
        process.env.HOOSHIX_DEVICE_JOB_DB ||
          join(dirname(deviceStatePath), "jobs.sqlite"),
      )
    : undefined;
const verifyPair = createPairTokenVerifier({
  issuer,
  audience: origin + "/pair/oauth",
  clientId,
  resolveKey: keys,
  claimPairToken: deviceStore.claim,
  ...(nativePolicy ? { isTokenCurrent: nativePolicy.isTokenCurrent } : {}),
});
const hub = createHub(
  {},
  {
    deviceStore,
    isAccountActive,
    ...(nativePolicy
      ? { sessionGeneration: nativePolicy.sessionGeneration }
      : {}),
    ...(process.env.HOOSHIX_ENABLE_PROJECT_WORKSPACES === "1"
      ? {
          sidebarProjects: projectStore,
          bindProjectFolder: projectStore.workspaces.bind,
          confirmProjectFolder: projectStore.workspaces.confirmsBinding,
          listDeviceProjects: (owner, cursor, deviceBindingId) =>
            projectStore.list(owner, "", cursor, "active", deviceBindingId),
          deviceProjectMemories: {
            ...projectStore.memories,
            get: projectStore.memories.getVersioned,
          },
          projectExecution: projectStore.workspaces,
          skipProjectFileConfirmation: skipProjectFileConfirmation === "1",
        }
      : {}),
    enableFileReads,
    enableFileWrites,
    enableFileEdits,
    enableFileDeletes,
    enableFileListings,
    enableTerminal,
    ...(jobStore ? { jobStore } : {}),
    ...(process.env.HOOSHIX_ENABLE_BACKGROUND_RUNNER === "1"
      ? {
          createBackgroundRunner: (activeDevice) =>
            openRunnerLedger(runnerDatabase, activeDevice),
        }
      : {}),
    // Normal extension heartbeats are 27–33 seconds apart.
    heartbeatTtl: 100_000,
    freshStatusMs: 50_000,
    verifyPairToken: async (token) => {
      const authorization = await verifyPair(token);
      if (
        authorization &&
        nativePolicy &&
        !nativePolicy.permits(
          typeof authorization === "string"
            ? authorization
            : authorization.account,
          "device:pair",
        )
      )
        return null;
      return authorization;
    },
  },
);
await hub.listen(config.devicePort);
const mcp = createMcpServer({
  issuer,
  resource,
  isAccountActive,
  ...(nativePolicy
    ? {
        filterAccountScopes: nativePolicy.filter,
        isTokenCurrent: nativePolicy.isTokenCurrent,
      }
    : {}),
  resolveKey: keys,
  ...(projectWorkflowMode === undefined ? {} : { projectWorkflowMode }),
  services: { hub, projects: projectStore },
  uploadDownloadHosts: config.uploadDownloadHosts,
  enableOfflineAccess,
  enableFileReads,
  enableFileWrites,
  enableFileEdits,
  enableFileDeletes,
  enableFileListings,
  enableTerminal,
});
attachIssuerDiscovery(mcp, {
  realm: config.realmPath,
  issuer,
  request: issuerRequest,
  enableOfflineAccess,
  enableProjects: true,
  enableBackgroundRunner: !!hub.runnerJobs,
  enableFileReads,
  enableFileWrites,
  enableFileEdits,
  enableFileDeletes,
  enableFileListings,
  enableTerminal,
});
attachIdentityAdmission(mcp);
// These counters are local only; the public Caddy routes do not forward this endpoint.
mcp.get("/internal/pilot-diagnostics", (_req, res) =>
  res.set("Cache-Control", "no-store").json(hub.diagnostics()),
);
const server = mcp.listen(config.mcpPort, "127.0.0.1", () =>
  console.log("MCP hub listening on loopback."),
);
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
const stopDeletionPoll =
  nativePolicy &&
  pollAccountDeletions(
    () =>
      sweepAccountDeletions(
        deviceStatePath,
        nativePolicy.pendingDeletions,
        async (account) => {
          await hub.purgeAccount(account, () => mcp.drainAccount(account));
          await projectStore.purgeAccount(account);
          if (!hub.runnerJobs && existsSync(runnerDatabase)) {
            const runner = await openSqliteRunnerLedger(runnerDatabase, false);
            try {
              await runner.write((repo) => repo.purgeAccount(account));
            } finally {
              await runner.close();
            }
          }
        },
      ),
    "Hub",
  );
server.once("error", () => {
  void (async () => {
    await stopDeletionPoll?.();
    await Promise.all([projectStore.close(), hub.close()]);
  })();
  process.exitCode = 1;
});
