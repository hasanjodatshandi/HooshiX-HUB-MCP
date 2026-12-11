import { DatabaseSync } from "node:sqlite";
const jobId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const operation = "validate_sample_data";
const profile = "node_build_test_v1";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type NodeTask = { projectId: string; folderGrantId: string };
type Poll = { id: string; status: "queued" | "running"; cancelRequested?: true }
  & ({ operation: typeof operation } | { operation: typeof profile; input: NodeTask });
type RunProfile = (input: NodeTask, signal: AbortSignal) =>
  Promise<{ status: "complete" | "failed" | "interrupted"; percent: 0 | 100; output: string }>;

function parseJobs(value: unknown, withProfile: boolean): Poll[] {
  if (
    !value || typeof value !== "object" || Object.keys(value).length !== 1 ||
    !("jobs" in value) || !Array.isArray(value.jobs) || value.jobs.length > 8
  ) throw new Error("invalid_runner_jobs");
  return value.jobs.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("invalid_runner_job");
    const job = item as Record<string, unknown>;
    const { id, status, cancelRequested, input } = job;
    if (typeof id !== "string" || !jobId.test(id) ||
        (status !== "queued" && status !== "running") ||
        ("cancelRequested" in job && cancelRequested !== true)) throw new Error("invalid_runner_job");
    const base = { id, status, ...(cancelRequested === true ? { cancelRequested: true as const } : {}) };
    const expected = 3 + (cancelRequested === true ? 1 : 0);
    if (Object.keys(job).length === expected && job.operation === operation && !("input" in job))
      return { ...base, status, operation };
    if (withProfile && Object.keys(job).length === expected + 1 && job.operation === profile && input && typeof input === "object") {
      const { projectId, folderGrantId } = input as Record<string, unknown>;
      if (Object.keys(input).length === 2 &&
          typeof projectId === "string" && uuid.test(projectId) &&
          typeof folderGrantId === "string" && uuid.test(folderGrantId))
        return { ...base, status, operation: profile, input: { projectId, folderGrantId } };
    }
    throw new Error("invalid_runner_job");
  });
}
type Transport = (route: "poll" | "report", json?: object) => Promise<unknown>;
type State = "running" | "complete" | "failed" | "interrupted" | "cancelled";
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
  withProjectProfile = false,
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
        ...(withProjectProfile ? {"x-hooshix-runner-profile":"node-build-test-v1"} : {}),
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

export function openRunnerSync(file: string, transport: Transport, runProfile?: RunProfile) {
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS runner_local (id TEXT PRIMARY KEY, status TEXT NOT NULL, seq INTEGER NOT NULL, percent INTEGER NOT NULL, output TEXT NOT NULL, ack INTEGER NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS runner_outbox (id TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, percent INTEGER NOT NULL, output TEXT NOT NULL, PRIMARY KEY(id,seq)) STRICT; CREATE TABLE IF NOT EXISTS runner_local_profiles (id TEXT PRIMARY KEY, project TEXT NOT NULL, grant_id TEXT NOT NULL, started INTEGER NOT NULL DEFAULT 0) STRICT;",
  );
  const observe = db.prepare(
    "INSERT OR IGNORE INTO runner_local VALUES (?,'running',1,0,?,0)",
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
    "SELECT id,status,seq,percent,output FROM runner_local WHERE status='running' AND ack>=1 AND id NOT IN (SELECT id FROM runner_local_profiles) ORDER BY rowid LIMIT 2",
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
  const pendingProfiles = db.prepare("SELECT p.id,p.project,p.grant_id,p.started FROM runner_local_profiles p JOIN runner_local l ON l.id=p.id WHERE l.status='running' AND l.ack>=1 ORDER BY l.rowid LIMIT 2");
  const seenProfile = db.prepare("INSERT INTO runner_local_profiles(id,project,grant_id) VALUES (?,?,?)");
  const markProfileStarted = db.prepare("UPDATE runner_local_profiles SET started=1 WHERE id=? AND started=0");
  const working = new Map<string,{controller:AbortController; task:Promise<void>; cancelled:boolean}>();
  let stopped = false;
  function tickProfiles() {
    if (!runProfile || stopped) return;
    for (const row of pendingProfiles.all() as {id:string;project:string;grant_id:string;started:number}[]) {
      if (working.has(row.id)) continue;
      if (row.started) {
        advance("interrupted",0,"Project build and test interrupted before recovery",row.id);
        continue;
      }
      if (working.size >= 1 || markProfileStarted.run(row.id).changes !== 1) continue;
      const controller = new AbortController();
      const worker = {controller,cancelled:false,task:Promise.resolve()};
      worker.task = Promise.resolve().then(() => runProfile({
        projectId:row.project,folderGrantId:row.grant_id,
      },controller.signal)).then(result => {
        advance(worker.cancelled?"cancelled":result.status,worker.cancelled?0:result.percent,
          worker.cancelled?"Project build and test cancelled":result.output,row.id);
      }, () => {
        advance(worker.cancelled?"cancelled":"failed",0,
          worker.cancelled?"Project build and test cancelled":"Project build worker unavailable",row.id);
      }).finally(() => working.delete(row.id));
      working.set(row.id,worker);
    }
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
        const response = parseJobs(await transport("poll"), !!runProfile);
        for (const job of response) {
          const existing = get.get(job.id);
          if (existing) {
            if (job.cancelRequested && existing.status === "running") {
              const worker = working.get(job.id);
              if (worker) {
                worker.cancelled = true;
                worker.controller.abort();
              } else {
                advance("cancelled", Number(existing.percent), "Cancelled on runner", job.id);
              }
            }
            continue;
          }
          if (
            job.status !== "queued" ||
            !accepting ||
            Number(active.get()?.n) >= 2
          )
            continue;
          transaction(() => {
            if (observe.run(job.id, job.operation === operation ? "Started validation" : "Accepted project build and test").changes !== 1) return;
            if (job.operation === profile) seenProfile.run(job.id,job.input.projectId,job.input.folderGrantId);
            enqueue.run(job.id);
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
    advanceProjectProfiles: tickProfiles,
    async stopProjectProfiles() {
      stopped = true;
      for (const worker of working.values()) worker.controller.abort();
      await Promise.all([...working.values()].map(({task}) => task));
    },
    active: () => Number(active.get()?.n ?? 0),
    state: (id: string) => get.get(id),
    close: () => db.close(),
  };
}
