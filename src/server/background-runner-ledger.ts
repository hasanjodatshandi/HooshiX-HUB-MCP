import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const requestPattern = /^[a-zA-Z0-9_-]{1,80}$/;
// This is a fixed, bundled workload. The caller cannot supply a command or a filesystem path.
const workload = "validate_sample_data";
type Terminal = "complete" | "failed" | "cancelled" | "interrupted";
type Status = "queued" | "running" | Terminal;
type Row = {
  id: string;
  status: Status;
  seq: number;
  percent: number | null;
  output: string | null;
};
type Report = Omit<Row, "id">;
const stages = new Set<Status>([
  "running",
  "complete",
  "failed",
  "cancelled",
  "interrupted",
]);
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function openRunnerLedger(
  path: string,
  activeDevice = (_account: string, _device: string) => true,
) {
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS runner_credentials (device TEXT PRIMARY KEY, account TEXT NOT NULL, hash TEXT NOT NULL UNIQUE) STRICT;" +
      "CREATE TABLE IF NOT EXISTS runner_cancellations (id TEXT PRIMARY KEY) STRICT;" +
      "CREATE TABLE IF NOT EXISTS runner_jobs (id TEXT PRIMARY KEY, device TEXT NOT NULL, account TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL, seq INTEGER NOT NULL, percent INTEGER, output TEXT, UNIQUE(account,request)) STRICT;",
  );
  const enroll = db.prepare(
    "INSERT INTO runner_credentials VALUES (?,?,?) ON CONFLICT(device) DO UPDATE SET hash=excluded.hash WHERE account=excluded.account",
  );
  const authorized = db.prepare(
    "SELECT account,device FROM runner_credentials WHERE hash=?",
  );
  const deviceFor = db.prepare(
    "SELECT device FROM runner_credentials WHERE device=? AND account=?",
  );
  const revoke = db.prepare(
    "DELETE FROM runner_credentials WHERE account=? AND device=?",
  );
  const row = db.prepare(
    "SELECT id,status,seq,percent,output FROM runner_jobs WHERE id=? AND account=?",
  );
  const request = db.prepare(
    "SELECT id,device FROM runner_jobs WHERE account=? AND request=?",
  );
  const pendingCount = db.prepare(
    "SELECT count(*) AS n FROM runner_jobs WHERE account=?",
  );
  const insert = db.prepare(
    "INSERT INTO runner_jobs VALUES (?,?,?,?,'queued',0,NULL,NULL)",
  );
  const queuedCancel = db.prepare(
    "UPDATE runner_jobs SET status='cancelled',output='Cancelled before start' WHERE id=? AND account=? AND status='queued'",
  );
  const requestCancel = db.prepare(
    "INSERT OR IGNORE INTO runner_cancellations VALUES (?)",
  );
  const cancelRequested = db.prepare(
    "SELECT id FROM runner_cancellations WHERE id=?",
  );
  const cancelAck = db.prepare(
    "SELECT id FROM runner_jobs WHERE id=? AND account=? AND device=? AND status='cancelled' AND seq=0",
  );
  const poll = db.prepare(
    "SELECT id,status FROM runner_jobs WHERE device=? AND account=? AND status IN ('queued','running') ORDER BY rowid LIMIT 8",
  );
  const update = db.prepare(
    "UPDATE runner_jobs SET status=?,seq=?,percent=?,output=? WHERE id=? AND account=? AND device=? AND seq=?",
  );
  const own = db.prepare(
    "SELECT id,status,seq,percent,output FROM runner_jobs WHERE id=? AND account=? AND device=?",
  );
  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function authenticate(token: string) {
    const who = tokenPattern.test(token)
      ? (authorized.get(digest(token)) as
          | { device: string; account: string }
          | undefined)
      : undefined;
    return who && activeDevice(who.account, who.device) ? who : undefined;
  }
  return {
    // Call only after a separately authenticated device has granted Runner access.
    issue(account: string, device: string) {
      if (!account || !device) return;
      const token = randomBytes(32).toString("base64url");
      return enroll.run(device, account, digest(token)).changes === 1
        ? token
        : undefined;
    },
    revoke: (account: string, device: string) =>
      revoke.run(account, device).changes === 1,
    submit(
      account: string,
      device: string,
      requestId: string,
      operation: string,
    ) {
      if (!requestPattern.test(requestId) || operation !== workload) return;
      return transaction(() => {
        if (!activeDevice(account, device) || !deviceFor.get(device, account))
          return;
        const prior = request.get(account, requestId);
        if (prior)
          return prior.device === device
            ? { id: prior.id as string }
            : undefined;
        if (Number(pendingCount.get(account)?.n) >= 1000) return;
        const id = randomUUID();
        insert.run(id, device, account, requestId);
        return { id };
      });
    },
    result: (account: string, id: string) =>
      row.get(id, account) as Row | undefined,
    cancel(account: string, id: string) {
      return transaction(() => {
        const job = row.get(id, account) as Row | undefined;
        if (!job) return;
        if (job.status === "queued") {
          queuedCancel.run(id, account);
          return { status: "cancelled" } as const;
        }
        if (job.status === "running") {
          requestCancel.run(id);
          return { status: "cancelling" } as const;
        }
        return {
          status: job.status === "cancelled" ? "cancelled" : "finished",
        } as const;
      });
    },
    cancelledBeforeStart(token: string, id: string) {
      const who = authenticate(token);
      return Boolean(who && cancelAck.get(id, who.account, who.device));
    },
    // Resend unacknowledged IDs. The runner must record each ID durably before starting work.
    poll(token: string) {
      const who = authenticate(token);
      if (!who) return;
      return poll
        .all(who.device, who.account)
        .map((row) => ({
          id: row.id as string,
          status: row.status as Status,
          operation: workload,
          ...(cancelRequested.get(row.id as string)
            ? { cancelRequested: true as const }
            : {}),
        }));
    },
    report(token: string, id: string, data: Report) {
      if (
        !data ||
        !stages.has(data.status) ||
        !Number.isSafeInteger(data.seq) ||
        data.seq <= 0 ||
        (data.percent !== null &&
          (!Number.isInteger(data.percent) ||
            data.percent < 0 ||
            data.percent > 100)) ||
        (data.output !== null &&
          (typeof data.output !== "string" || data.output.length > 512))
      )
        return false;
      return transaction(() => {
        const who = authenticate(token);
        if (!who) return false;
        const job = own.get(id, who.account, who.device) as Row | undefined;
        if (!job) return false;
        if (data.seq === job.seq)
          return (
            data.status === job.status &&
            data.percent === job.percent &&
            data.output === job.output
          );
        if (data.seq < job.seq || !["queued", "running"].includes(job.status))
          return false;
        if (
          job.status === "queued" &&
          data.status !== "running" &&
          data.status !== "cancelled"
        )
          return false;
        if (
          job.percent !== null &&
          data.percent !== null &&
          job.percent > data.percent
        )
          return false;
        return (
          update.run(
            data.status,
            data.seq,
            data.percent,
            data.output,
            id,
            who.account,
            who.device,
            job.seq,
          ).changes === 1
        );
      });
    },
    close: () => db.close(),
  };
}
