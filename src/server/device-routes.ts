import type { DeviceSidebarActions } from "./device-sidebar-actions.js";
import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from "node:http";
import { digest, projectDeviceId, type Device } from "./devices/domain.js";
import type { DeviceRegistry } from "./devices/application/registry.js";
import type { PairAuthorization } from "./pair-token.js";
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

type Reply = (code: number, body: object) => void;

type DeviceRoutes = {
  verifyPairToken:
    | ((token: string) => Promise<PairAuthorization | null>)
    | undefined;
  registry: DeviceRegistry;
  jobs: DeviceJobs | undefined;
  identifyRunner?: (
    token: string,
  ) => Promise<{ account: string; device: string } | undefined>;
  runnerRoute?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  bindProjectFolder?: BindDeviceProject;
  confirmProjectFolder?: BindDeviceProject;
  listDeviceProjects?: ListDeviceProjects;
  deviceProjectMemories?: DeviceProjectMemories;
  sidebar?: DeviceSidebarActions;
};

// If the enrollment response is lost, the device can check with the key it already has.
async function requestedDeviceKey(
  req: IncomingMessage,
  getByKeyHash: DeviceRegistry["getByKeyHash"],
) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    return undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024) throw new Error("Invalid enrollment input");
    chunks.push(chunk);
  }
  const {
    deviceKey: value,
    deviceName,
    installationId,
  } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value) ||
    getByKeyHash(digest(value))
  ) {
    throw new Error("Invalid enrollment key");
  }
  if (
    deviceName !== undefined &&
    (typeof deviceName !== "string" ||
      !deviceName.trim() ||
      deviceName.length > 120 ||
      /[\x00-\x1f\x7f]/.test(deviceName))
  )
    throw new Error("Invalid device name");
  if (
    installationId !== undefined &&
    (typeof installationId !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(installationId))
  )
    throw new Error("Invalid installation ID");
  return {
    key: value,
    name: deviceName?.trim() as string | undefined,
    installationId: installationId ? digest(installationId) : undefined,
  };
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
  const { verifyPairToken, registry } = routes;
  const header = req.headers.authorization ?? "";
  const jwt =
    header.length <= 8200
      ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(header)?.[1]
      : undefined;
  let authorization, enrollment;
  try {
    authorization = jwt && verifyPairToken ? await verifyPairToken(jwt) : null;
    const account =
      typeof authorization === "string"
        ? authorization
        : authorization?.account;
    if (!account || !registry.canAccess(account))
      return reply(401, { error: "unauthorized" });
    enrollment = await requestedDeviceKey(req, registry.getByKeyHash);
  } catch {
    return reply(400, { error: "invalid_enrollment" });
  }
  try {
    if (!authorization) return reply(401, { error: "unauthorized" });
    const result = registry.enroll(
      typeof authorization === "string" ? authorization : authorization.account,
      enrollment?.key,
      enrollment?.name,
      enrollment?.installationId,
      typeof authorization === "string" ? 0 : authorization.generation,
    );
    if (!("error" in result)) return reply(200, result);
    return reply(
      result.error === "unauthorized"
        ? 401
        : result.error === "invalid_enrollment"
          ? 400
          : 409,
      result,
    );
  } catch {
    return reply(503, { error: "device_store_unavailable" });
  }
}

/**
 * Uses the internal status credential to identify the account and checks its hub access.
 * Reports the account's device status from its last poll without contacting the device.
 */
function readStatus(bearer: string, reply: Reply, routes: DeviceRoutes) {
  const state = routes.registry.status(bearer);
  return state ? reply(200, { state }) : reply(401, { error: "unauthorized" });
}

// Remove the device registration and invalidate its key without deleting the user account.
function disconnectDevice(device: Device, reply: Reply, routes: DeviceRoutes) {
  try {
    routes.registry.disconnect(device);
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
  const device = routes.registry.getByKeyHash(digest(bearer));
  if (!device || !routes.registry.canAccess(device.account)) {
    if (path === "/poll") routes.registry.rejectHeartbeat();
    return reply(401, { error: "unauthorized" });
  }
  if (path === "/poll") {
    routes.registry.heartbeat(device);
    return reply(200, { ok: true });
  }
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
  const runner = req.headers["x-hooshix-executor"] === "runner-v1";
  const credentialHash = digest(bearer);
  const identity = runner ? await routes.identifyRunner?.(bearer) : undefined;
  if (runner && !identity) return reply(401, { error: "unauthorized" });
  const key = identity?.device ?? credentialHash;
  const device = routes.registry.getByKeyHash(key);
  const allowed = () =>
    device &&
    routes.registry.isCurrent(device) &&
    (!identity || identity.account === device.account);
  if (!device || !allowed()) return reply(401, { error: "unauthorized" });
  if (req.url === "/jobs/next" || req.url === "/jobs/patch-next") {
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const lane =
        req.url === "/jobs/patch-next"
          ? req.headers["x-hooshix-job-lane"] === "path-v1"
            ? "path"
            : "patch"
          : false;
      if (runner) {
        routes.registry.runnerHeartbeat(device);
        if (req.headers["x-hooshix-runner-heartbeat"] === "1")
          return reply(200, { job: null });
      }
      const job = await jobs.next(
        key,
        controller.signal,
        lane,
        runner
          ? {
              executor: credentialHash,
              files: req.headers["x-hooshix-runner-files"] === "project-v1",
              workFolder:
                req.headers["x-hooshix-runner-work-folder"] ===
                projectDeviceId(key),
              canClaim: () =>
                !!allowed() && !routes.registry.interactiveActive(device),
            }
          : undefined,
      );
      if (res.destroyed) return;
      if (!allowed()) return reply(401, { error: "unauthorized" });
      return reply(
        200,
        runner && job
          ? { job, deviceBindingId: projectDeviceId(key) }
          : { job: job ?? null },
      );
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
  if (runner && !(await routes.identifyRunner?.(bearer)))
    return reply(401, { error: "unauthorized" });
  const { id, ...result } = data;
  return (await jobs.complete(
    key,
    id,
    result,
    runner ? credentialHash : undefined,
  ))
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
      const device = routes.registry.getByKeyHash(key);
      const current = () => !!device && routes.registry.isCurrent(device);
      return bindDeviceProjectFolder(
        req,
        reply,
        device,
        current,
        routes.bindProjectFolder,
        routes.confirmProjectFolder,
        routes.listDeviceProjects,
        routes.deviceProjectMemories,
        routes.sidebar,
      );
    }
    if (req.url === "/status") return readStatus(bearer, reply, routes);
    if (
      req.url === "/jobs/next" ||
      req.url === "/jobs/patch-next" ||
      req.url === "/jobs/result"
    ) {
      try {
        return await handleJob(req, res, bearer, reply, routes);
      } catch {
        if (!res.headersSent && !res.destroyed)
          return reply(503, { error: "job_service_unavailable" });
      }
      return;
    }
    return handleDeviceAction(req.url, bearer, reply, routes);
  };
}
