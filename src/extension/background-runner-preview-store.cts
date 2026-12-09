import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

type PreviewRow = {
  id: ReturnType<typeof randomUUID>;
  status: "queued" | "running" | "complete" | "interrupted";
  progress: number;
  starts: number;
  output: string | null;
};

const limit = 2;
const capacity = 40;

export function openBackgroundRunnerPreview(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(
    "PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
  );
  db.exec(
    [
      "CREATE TABLE IF NOT EXISTS preview_control (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);",
      "INSERT OR IGNORE INTO preview_control VALUES (1,0);",
      "CREATE TABLE IF NOT EXISTS preview_jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL, starts INTEGER NOT NULL, output TEXT, UNIQUE(owner,request_id));",
    ].join("\n"),
  );
  const flag = db.prepare("SELECT enabled FROM preview_control WHERE id=1");
  const enabled = () => flag.get()?.enabled === 1;
  const set = db.prepare("UPDATE preview_control SET enabled=? WHERE id=1");
  const find = db.prepare(
    "SELECT id,status,progress,starts,output FROM preview_jobs WHERE owner=? AND id=?",
  );
  const findRequest = db.prepare(
    "SELECT id,status,progress,starts,output FROM preview_jobs WHERE owner=? AND request_id=?",
  );
  const count = db.prepare("SELECT count(*) AS n FROM preview_jobs");
  const insert = db.prepare(
    "INSERT INTO preview_jobs VALUES (?,?,?,'queued',0,0,NULL)",
  );
  const pending = db.prepare(
    "SELECT count(*) AS n FROM preview_jobs WHERE status='running'",
  );
  const advance = db.prepare(
    "UPDATE preview_jobs SET progress=progress+10, status=CASE WHEN progress>=90 THEN 'complete' ELSE 'running' END, output=CASE WHEN progress>=90 THEN 'Sample complete' ELSE 'Sample progress' END WHERE status='running'",
  );
  const claim = db.prepare(
    "UPDATE preview_jobs SET status='running',starts=starts+1,output='Sample started' WHERE id IN (SELECT id FROM preview_jobs WHERE status='queued' ORDER BY rowid LIMIT ?)",
  );
  const interrupted = db.prepare(
    "UPDATE preview_jobs SET status='interrupted', output='Runner restarted; sample not replayed' WHERE status='running'",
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
  return {
    enabled,
    setEnabled: (value: boolean) => {
      set.run(value ? 1 : 0);
    },
    submit(owner: string, requestId: string): PreviewRow | undefined {
      if (!/^[\w.-]{1,100}$/.test(requestId) || !owner || owner.length > 256)
        return;
      return transaction(() => {
        const previous = findRequest.get(owner, requestId) as
          | PreviewRow
          | undefined;
        if (previous) return previous;
        if (!enabled() || Number(count.get()?.n) >= capacity) return;
        const id = randomUUID();
        insert.run(id, owner, requestId);
        return find.get(owner, id) as PreviewRow | undefined;
      });
    },
    get: (owner: string, id: string) =>
      find.get(owner, id) as PreviewRow | undefined,
    recover: () => {
      interrupted.run();
    },
    tick() {
      return transaction(() => {
        advance.run();
        const accepting = enabled();
        if (accepting) claim.run(Math.max(0, limit - Number(pending.get()?.n)));
        return { accepting, active: Number(pending.get()?.n) };
      });
    },
    close: () => db.close(),
  };
}
