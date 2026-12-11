import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from "node:http";
import { digest } from "./device-store.js";
import {
  bindDeviceProjectFolder,
  type BindDeviceProject,
  type ListDeviceProjects,
  type DeviceProjectMemories,
} from "./project-device-binding.js";
import type { DeviceJobs } from "./device-jobs.js";
import {
  clientRateKey,
  createRateLimiter,
  replyRateLimited,
} from "./rate-limit.js";
import type { Device, HubCounters } from "./hub.js";

type Reply = (code: number, body: object) => void;

type DeviceRoutes = {
  verifyPairToken: ((token: string) => Promise<string | null>) | undefined;
  canAccess: (account: string) => boolean;
  enroll: (account: string, key?: string) => { deviceToken: string };
  disconnect: (device: Device) => void;
  members: ReadonlyMap<string, string>;
  devices: ReadonlyMap<string, Device>;
  byToken: ReadonlyMap<string, Device>;
  counts: HubCounters;
  now: () => number;
  heartbeatTtl: number;
  freshStatusMs: number;
  jobs: DeviceJobs | undefined;
  runnerRoute?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  bindProjectFolder?: BindDeviceProject;
  confirmProjectFolder?: BindDeviceProject;
  listDeviceProjects?: ListDeviceProjects;
  deviceProjectMemories?: DeviceProjectMemories;
};

// If the enrollment response is lost, the device can check with the key it already has.
async function requestedDeviceKey(
  req: IncomingMessage,
  byToken: ReadonlyMap<string, Device>,
) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    return undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128) throw new Error("Invalid enrollment input");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")).deviceKey;
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value) ||
    byToken.has(digest(value))
  ) {
    throw new Error("Invalid enrollment key");
  }
  return value;
}

/**
 * Handles device pairing: verifies the pairing token and checks the account's hub access.
 * Validates the optional device key, then rechecks access and key availability before enrollment.
 * Enrolls the device for that account and returns the enrollment result to the extension.
 */
async function pairDevice(
  req: IncomingMessage,
  reply: Reply,
  routes: DeviceRoutes,
) {
  const { verifyPairToken, canAccess, enroll, byToken } = routes;
  const header = req.headers.authorization ?? "";
  const jwt =
    header.length <= 8200
      ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(header)?.[1]
      : undefined;
  let account, key;
  try {
    account = jwt && verifyPairToken ? await verifyPairToken(jwt) : null;
    if (!account || !canAccess(account))
      return reply(401, { error: "unauthorized" });
    key = await requestedDeviceKey(req, byToken);
  } catch {
    return reply(400, { error: "invalid_enrollment" });
  }
  if (!canAccess(account)) return reply(401, { error: "unauthorized" });
  // Check again after reading the body: another request may have registered the same key in the meantime.
  if (key && byToken.has(digest(key)))
    return reply(400, { error: "invalid_enrollment" });
  try {
    return reply(200, enroll(account, key));
  } catch {
    return reply(503, { error: "device_store_unavailable" });
  }
}

/**
 * Uses the internal status credential to identify the account and checks its hub access.
 * Reports the account's device status from its last poll without contacting the device.
 */
function readStatus(bearer: string, reply: Reply, routes: DeviceRoutes) {
  const {
    members,
    devices,
    canAccess,
    counts,
    now,
    heartbeatTtl,
    freshStatusMs,
  } = routes;
  // Use the last poll to report this account's device status, not server health.
  // Resolve the account from verified credentials, never from chat input or an arbitrary ID.
  const owner = members.get(bearer);
  if (!owner || !canAccess(owner)) return reply(401, { error: "unauthorized" });
  counts.statusCalls++;
  const device = devices.get(owner);
  if (
    !device ||
    device.lastSeen === undefined ||
    device.lastSeen + heartbeatTtl <= now()
  ) {
    counts.offlineReplies++;
    return reply(200, { state: "offline" });
  }
  // A recent authenticated heartbeat is enough to report the device as ready.
  if (now() - device.lastSeen <= freshStatusMs) {
    counts.heartbeatReady++;
    return reply(200, { state: "ready" });
  }
  counts.staleHeartbeats++;
  return reply(200, { state: "unreachable" });
}

// Update the device's last-seen timestamp after an authenticated poll.
function pollDevice(device: Device, reply: Reply, routes: DeviceRoutes) {
  routes.counts.polls++;
  device.lastSeen = routes.now();
  return reply(200, { ok: true });
}

// Remove the device registration and invalidate its key without deleting the user account.
function disconnectDevice(device: Device, reply: Reply, routes: DeviceRoutes) {
  try {
    routes.disconnect(device);
  } catch {
    return reply(503, { error: "device_store_unavailable" });
  }
  return reply(200, { state: "offline" });
}

// Check the device and its access once, then dispatch to the matching handler.
function handleDeviceAction(
  path: string | undefined,
  bearer: string,
  reply: Reply,
  routes: DeviceRoutes,
) {
  const device = routes.byToken.get(digest(bearer));
  if (!device || !routes.canAccess(device.account)) {
    if (path === "/poll") routes.counts.unauthorizedPolls++;
    return reply(401, { error: "unauthorized" });
  }
  if (path === "/poll") return pollDevice(device, reply, routes);
  if (path === "/disconnect") return disconnectDevice(device, reply, routes);
  return reply(404, { error: "not_found" });
}

// Accept bounded job results only from the device that received the job.
async function handleJob(
  req: IncomingMessage,
  res: ServerResponse,
  bearer: string,
  reply: Reply,
  routes: DeviceRoutes,
) {
  const jobs = routes.jobs;
  if (!jobs) return reply(404, { error: "not_found" });
  const key = digest(bearer);
  const device = routes.byToken.get(key);
  const allowed = () =>
    device &&
    routes.byToken.get(key) === device &&
    routes.canAccess(device.account);
  if (!allowed()) return reply(401, { error: "unauthorized" });
  if (req.url === "/jobs/next" || req.url === "/jobs/patch-next") {
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const lane = req.url === "/jobs/patch-next"
        ? req.headers["x-hooshix-job-lane"] === "path-v1" ? "path" : "patch"
        : false;
      const job = await jobs.next(key, controller.signal, lane);
      if (res.destroyed) return;
      if (!allowed()) return reply(401, { error: "unauthorized" });
      return reply(200, { job: job ?? null });
    } finally {
      res.off("close", close);
    }
  }
  if (!req.headers["content-type"]?.startsWith("application/json"))
    return reply(400, { error: "invalid_result" });
  let data: unknown;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    // Terminal and background command results can carry up to 10 MiB of text.
    const maxResultBytes = 32 * 1024 * 1024;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxResultBytes) throw new Error("Result too large");
      chunks.push(chunk);
    }
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return reply(400, { error: "invalid_result" });
  }
  if (!allowed()) return reply(401, { error: "unauthorized" });
  if (
    !data ||
    typeof data !== "object" ||
    !("id" in data) ||
    typeof data.id !== "string"
  )
    return reply(400, { error: "invalid_result" });
  const { id, ...result } = data;
  return jobs.complete(key, id, result)
    ? reply(200, { ok: true })
    : reply(404, { error: "job_not_found" });
}

// Send the HTTP status and JSON body back to the caller.
function jsonReply(res: ServerResponse): Reply {
  return (code, body) => {
    res.writeHead(code, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
}

/**
 * Builds the hub's HTTP request handler. Accepts only POST and checks rate limits
 * before passing requests to the route handlers.
 * Pairing verifies a sign-in token, status uses an internal account key,
 * and poll and disconnect use a device key. Each route handles its own work.
 */
export function createDeviceRequestHandler(
  routes: DeviceRoutes,
): RequestListener {
  const allRequests = createRateLimiter(12_000, 60_000, 1);
  const perClient = createRateLimiter(1800);
  const allPairs = createRateLimiter(72, 60_000, 1);
  const pairsPerClient = createRateLimiter(24);
  return async (req, res) => {
    const reply = jsonReply(res);
    if (req.method !== "POST") return reply(404, { error: "not_found" });
    const client = clientRateKey(req);
    const pairing = req.url === "/pair/oauth";
    const retry =
      perClient(client) ||
      allRequests("all") ||
      (pairing ? pairsPerClient(client) || allPairs("all") : 0);
    if (retry) return replyRateLimited(res, retry);
    if (pairing) return pairDevice(req, reply, routes);
    if (
      req.url?.startsWith("/runner/") &&
      routes.runnerRoute &&
      (await routes.runnerRoute(req, res))
    )
      return;
    // Read the bearer key: status uses an internal account key, while poll and disconnect use a device key, not a sign-in JWT.
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization ?? "",
    )?.[1];
    if (!bearer) return reply(401, { error: "unauthorized" });
    if (req.url === "/project-folders/bind") {
      const key = digest(bearer);
      const device = routes.byToken.get(key);
      const current = () =>
        !!device &&
        routes.byToken.get(key) === device &&
        routes.canAccess(device.account);
      return bindDeviceProjectFolder(
        req,
        reply,
        device,
        current,
        routes.bindProjectFolder,
        routes.confirmProjectFolder,
        routes.listDeviceProjects,
        routes.deviceProjectMemories,
      );
    }
    if (req.url === "/status") return readStatus(bearer, reply, routes);
    if (req.url === "/jobs/next" || req.url === "/jobs/patch-next" || req.url === "/jobs/result")
      return handleJob(req, res, bearer, reply, routes);
    return handleDeviceAction(req.url, bearer, reply, routes);
  };
}
