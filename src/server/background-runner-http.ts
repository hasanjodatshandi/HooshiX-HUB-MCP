import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunnerLedger } from "./runner/application/ledger.js";
import { z } from "zod/v4";

type DeviceIdentity = { account: string; device: string };
const routes = new Set(["/runner/enroll", "/runner/poll", "/runner/report"]);
const report = z.strictObject({
  id: z.uuid(),
  status: z.enum(["running", "complete", "failed", "cancelled", "interrupted"]),
  seq: z.number().int().positive(),
  percent: z.number().int().min(0).max(100).nullable(),
  output: z.string().max(512).nullable(),
});

async function boundedReport(req: IncomingMessage) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
    return;
  const bytes: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > 4096) {
        req.resume();
        return;
      }
      bytes.push(buffer);
    }
    const value = report.safeParse(
      JSON.parse(Buffer.concat(bytes).toString("utf8")),
    );
    return value.success ? value.data : undefined;
  } catch {
    return;
  }
}

export function createRunnerHttp(
  ledger: Pick<
    RunnerLedger,
    "issue" | "poll" | "report" | "cancelledBeforeStart"
  >,
  verifyDeviceForEnrollment: (key: string) => DeviceIdentity | undefined,
) {
  return async function runnerRoute(req: IncomingMessage, res: ServerResponse) {
    if (!req.url || !routes.has(req.url)) return false;
    function reply(code: number, body: unknown) {
      res.writeHead(code, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
      return true;
    }
    if (req.method !== "POST") return reply(404, { error: "not_found" });
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization ?? "",
    )?.[1];
    if (!bearer) return reply(401, { error: "unauthorized" });
    try {
      if (req.url === "/runner/enroll") {
        // Device credentials provision the runner, but cannot fetch its queue.
        const device = verifyDeviceForEnrollment(bearer);
        if (!device) return reply(401, { error: "unauthorized" });
        const token = await ledger.issue(device.account, device.device, () => {
          const current = verifyDeviceForEnrollment(bearer);
          return (
            current?.account === device.account &&
            current.device === device.device
          );
        });
        return token
          ? reply(200, { token })
          : reply(403, { error: "runner_unavailable" });
      }
      const jobs = await ledger.poll(
        bearer,
        req.headers["x-hooshix-runner-profile"] === "node-build-test-v1",
      );
      if (!jobs) return reply(401, { error: "unauthorized" });
      if (req.url === "/runner/poll") return reply(200, { jobs });
      const parsed = await boundedReport(req);
      if (!parsed) return reply(400, { error: "invalid_report" });
      const { id, ...progress } = parsed;
      if (await ledger.report(bearer, id, progress))
        return reply(200, { ok: true });
      if (await ledger.cancelledBeforeStart(bearer, id))
        return reply(409, { cancelledBeforeStart: true });
      return reply(404, { error: "report_not_accepted" });
    } catch {
      return reply(503, { error: "runner_store_unavailable" });
    }
  };
}
