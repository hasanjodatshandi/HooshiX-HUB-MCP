import { DatabaseSync } from "node:sqlite";
const jobId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const operation = "validate_sample_data";
type Poll = {
  id: string;
  status: "queued" | "running";
  operation: typeof operation;
  cancelRequested?: true;
};
function parseJobs(value: unknown): Poll[] {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !("jobs" in value) ||
    !Array.isArray(value.jobs) ||
    value.jobs.length > 8
  )
    throw new Error("invalid_runner_jobs");
  return value.jobs.map((job: unknown) => {
    if (
      !job ||
      typeof job !== "object" ||
      (Object.keys(job).length !== 3 && Object.keys(job).length !== 4) ||
      (Object.keys(job).length === 4 &&
        !("cancelRequested" in job && job.cancelRequested === true)) ||
      !("id" in job) ||
      typeof job.id !== "string" ||
      !jobId.test(job.id) ||
      !("status" in job) ||
      (job.status !== "queued" && job.status !== "running") ||
      !("operation" in job) ||
      job.operation !== operation
    )
      throw new Error("invalid_runner_jobs");
    return {
      id: job.id,
      status: job.status,
      operation,
      ...("cancelRequested" in job && job.cancelRequested === true
        ? { cancelRequested: true as const }
        : {}),
    };
  });
}
type Transport = (route: "poll" | "report", json?: object) => Promise<unknown>;
type State = "running" | "complete" | "interrupted" | "cancelled";
type Update = {
  id: string;
  status: State;
  seq: number;
  percent: number;
  output: string;
};

export function secureRunnerTransport(
  origin: string,
  credential: string,
): Transport {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !/^[A-Za-z0-9_-]{43}$/.test(credential)
  )
    throw new Error("invalid_runner_connection");
  return async (route, json) => {
    const reply = await fetch(new URL("/runner/" + route, url), {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
      headers: {
        authorization: "Bearer " + credential,
        "content-type": "application/json",
      },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    if (!reply.ok && !(route === "report" && reply.status === 409))
      throw new Error("runner_transport_unavailable");
    const length = Number(reply.headers.get("content-length"));
    if (length > 4096) throw new Error("runner_response_too_large");
    const reader = reply.body?.getReader();
    if (!reader) throw new Error("runner_response_missing");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 4096) throw new Error("runner_response_too_large");
        chunks.push(Buffer.from(part.value));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  };
}

export function openRunnerSync(file: string, transport: Transport) {
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS runner_local (id TEXT PRIMARY KEY, status TEXT NOT NULL, seq INTEGER NOT NULL, percent INTEGER NOT NULL, output TEXT NOT NULL, ack INTEGER NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS runner_outbox (id TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, percent INTEGER NOT NULL, output TEXT NOT NULL, PRIMARY KEY(id,seq)) STRICT;",
  );
  const observe = db.prepare(
    "INSERT OR IGNORE INTO runner_local VALUES (?,'running',1,0,'Started validation',0)",
  );
  const get = db.prepare(
    "SELECT id,status,seq,percent,output,ack FROM runner_local WHERE id=?",
  );
  const ack = db.prepare("UPDATE runner_local SET ack=? WHERE id=? AND ack<?");
  const active = db.prepare(
    "SELECT count(*) AS n FROM runner_local WHERE status='running'",
  );
  const change = db.prepare(
    "UPDATE runner_local SET status=?,seq=seq+1,percent=?,output=? WHERE id=? AND status='running'",
  );
  const available = db.prepare(
    "SELECT id,status,seq,percent,output FROM runner_local WHERE status='running' AND ack>=1 ORDER BY rowid LIMIT 2",
  );
  const enqueue = db.prepare(
    "INSERT INTO runner_outbox SELECT id,seq,status,percent,output FROM runner_local WHERE id=?",
  );
  const report = db.prepare(
    "SELECT id,status,seq,percent,output FROM runner_outbox ORDER BY rowid LIMIT 32",
  );
  const discard = db.prepare("DELETE FROM runner_outbox WHERE id=?");
  const markCancelled = db.prepare(
    "UPDATE runner_local SET status='cancelled',output='Cancelled before start' WHERE id=? AND ack=0",
  );
  const remove = db.prepare("DELETE FROM runner_outbox WHERE id=? AND seq=?");
  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      db.exec("COMMIT");
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function advance(status: State, percent: number, output: string, id: string) {
    return transaction(() => {
      if (change.run(status, percent, output, id).changes !== 1) return false;
      enqueue.run(id);
      return true;
    });
  }
  let syncing = false;
  async function sendPending() {
    for (const entry of report.all()) {
      const row = entry as Update;
      const response = await transport("report", row);
      if (
        response &&
        typeof response === "object" &&
        "cancelledBeforeStart" in response &&
        response.cancelledBeforeStart === true
      ) {
        transaction(() => {
          if (markCancelled.run(row.id).changes === 1) discard.run(row.id);
        });
        continue;
      }
      if (
        !response ||
        typeof response !== "object" ||
        !("ok" in response) ||
        response.ok !== true
      )
        throw new Error("runner_report_unacknowledged");
      transaction(() => {
        ack.run(row.seq, row.id, row.seq);
        remove.run(row.id, row.seq);
      });
    }
  }
  return {
    async sync(accepting = true) {
      if (syncing) return;
      syncing = true;
      try {
        await sendPending();
        const response = parseJobs(await transport("poll"));
        for (const job of response) {
          const existing = get.get(job.id);
          if (existing) {
            if (job.cancelRequested && existing.status === "running")
              advance(
                "cancelled",
                Number(existing.percent),
                "Cancelled on runner",
                job.id,
              );
            continue;
          }
          if (
            job.status !== "queued" ||
            !accepting ||
            Number(active.get()?.n) >= 2
          )
            continue;
          transaction(() => {
            if (observe.run(job.id).changes === 1) enqueue.run(job.id);
          });
        }
        await sendPending();
      } finally {
        syncing = false;
      }
    },
    // The audited worker advances a fixed operation; remote callers cannot submit executable input.
    record(id: string, status: State, percent: number, output: string) {
      if (
        !jobId.test(id) ||
        !["running", "complete", "interrupted"].includes(status) ||
        !Number.isInteger(percent) ||
        percent < 0 ||
        percent > 100 ||
        output.length > 512
      )
        return false;
      const previous = get.get(id);
      if (!previous || Number(previous.percent) > percent) return false;
      return advance(status, percent, output, id);
    },
    advanceBundledValidation() {
      for (const row of available.all() as Update[]) {
        // Use only bundled deterministic data. Progress measures completed rows, not elapsed time.
        const first = row.percent * 200;
        const end = first + 2000;
        for (let i = first; i < end; i++) {
          const value: unknown = JSON.parse(
            JSON.stringify({ id: i, category: i % 5 }),
          );
          if (
            !value ||
            typeof value !== "object" ||
            !("id" in value) ||
            value.id !== i
          )
            throw new Error("fixed_validation_failed");
        }
        const percent = row.percent + 10;
        advance(
          percent === 100 ? "complete" : "running",
          percent,
          "Validated " + end + " of 20000 bundled rows",
          row.id,
        );
      }
    },
    active: () => Number(active.get()?.n ?? 0),
    state: (id: string) => get.get(id),
    close: () => db.close(),
  };
}
