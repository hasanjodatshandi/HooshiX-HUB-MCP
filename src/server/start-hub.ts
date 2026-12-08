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
import { dirname, join } from "node:path";
import { createRemoteJWKSet, customFetch } from "jose";
import { createHub } from "./hub.js";
import { openDeviceStore } from "./device-store.js";
import { createPairTokenVerifier } from "./pair-token.js";
import { createMcpServer } from "../mcp-server.js";
import { parseHubConfig, defaultHubConfig } from "./hub-config.js";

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
const baseAccess = publicAccounts ? isAccountId : accountAccess(subjectFile);
const revokedFile = process.env.HOOSHIX_REVOKED_ACCOUNTS_FILE;
if (revokedFile) readAllowedAccounts(revokedFile);
const isAccountActive = revokedFile
  ? withRevokedAccounts(baseAccess, revokedFile)
  : baseAccess;
const issuerRequest = createIssuerRelay(origin, config.relayPort);
const keyPath = config.realmPath + "/protocol/openid-connect/certs";
const keys = createRemoteJWKSet(
  new URL("http://127.0.0.1:" + config.relayPort + keyPath),
  {
    [customFetch]: () => issuerRequest(keyPath),
  },
);
// Stop startup if the prepared device state file is missing.
const deviceStatePath = process.env.HOOSHIX_PILOT_DEVICE_STATE ?? "";
const deviceStore = openDeviceStore(deviceStatePath, subjects, {
  isAccountActive,
});
const enableFileReads = process.env.HOOSHIX_ENABLE_FILE_READS === "1";
const enableFileWrites = process.env.HOOSHIX_ENABLE_FILE_WRITES === "1";
const enableFileEdits = process.env.HOOSHIX_ENABLE_FILE_EDITS === "1";
const enableFileDeletes = process.env.HOOSHIX_ENABLE_FILE_DELETES === "1";
const enableFileListings = process.env.HOOSHIX_ENABLE_FILE_LISTINGS === "1";
const enableTerminalLs = process.env.HOOSHIX_ENABLE_TERMINAL_LS === "1";
const jobStore =
  enableFileReads || enableFileWrites || enableFileEdits || enableFileDeletes || enableFileListings || enableTerminalLs
    ? (await import("./device-job-store.js")).openDeviceJobStore(
        process.env.HOOSHIX_DEVICE_JOB_DB ||
          join(dirname(deviceStatePath), "jobs.sqlite"),
      )
    : undefined;
const hub = createHub(
  {},
  {
    deviceStore,
    isAccountActive,
    enableFileReads,
    enableFileWrites,
    enableFileEdits,
    enableFileDeletes,
    enableFileListings,
    enableTerminalLs,
    ...(jobStore ? { jobStore } : {}),
    // Normal extension heartbeats are 27–33 seconds apart.
    heartbeatTtl: 100_000,
    freshStatusMs: 50_000,
    verifyPairToken: createPairTokenVerifier({
      issuer,
      audience: origin + "/pair/oauth",
      clientId,
      resolveKey: keys,
      claimPairToken: deviceStore.claim,
    }),
  },
);
await hub.listen(config.devicePort);
const mcp = createMcpServer({
  issuer,
  resource,
  isAccountActive,
  resolveKey: keys,
  services: { hub },
  uploadDownloadHosts: config.uploadDownloadHosts,
  enableFileReads,
  enableFileWrites,
  enableFileEdits,
  enableFileDeletes,
  enableFileListings,
  enableTerminalLs,
});
attachIssuerDiscovery(mcp, {
  realm: config.realmPath,
  issuer,
  request: issuerRequest,
  enableFileReads,
  enableFileWrites,
  enableFileEdits,
  enableFileDeletes,
  enableFileListings,
  enableTerminalLs,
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
server.once("error", () => {
  void hub.close();
  process.exitCode = 1;
});
