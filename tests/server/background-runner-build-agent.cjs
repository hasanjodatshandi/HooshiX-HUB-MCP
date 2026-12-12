// Local systemd smoke fixture; the MCP client cannot choose a command, compiler, config, or output path.
"use strict";
const { spawn } = require("node:child_process");
const { mkdirSync, readFileSync, realpathSync, statSync } = require("node:fs");
const { basename, dirname, join, relative, isAbsolute } = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

function openBuildStore(path) {
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS builds (id TEXT PRIMARY KEY, owner TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL, cancel INTEGER NOT NULL, log TEXT NOT NULL, exit_code INTEGER, UNIQUE(owner,request)) STRICT;",
  );
  const own = db.prepare(
    "SELECT id,status,cancel,log,exit_code FROM builds WHERE owner=? AND id=?",
  );
  const prior = db.prepare(
    "SELECT id,status,cancel,log,exit_code FROM builds WHERE owner=? AND request=?",
  );
  const add = db.prepare(
    "INSERT INTO builds VALUES (?,?,?,'queued',0,'Waiting for the local TypeScript build worker',NULL)",
  );
  const take = db.prepare(
    "UPDATE builds SET status='running',log='TypeScript compiler starting' WHERE id=(SELECT id FROM builds WHERE status='queued' ORDER BY rowid LIMIT 1) RETURNING id",
  );
  const row = db.prepare("SELECT status,cancel,log FROM builds WHERE id=?");
  const note = db.prepare(
    "UPDATE builds SET log=? WHERE id=? AND status='running'",
  );
  const finish = db.prepare(
    "UPDATE builds SET status=?,log=?,exit_code=? WHERE id=? AND status='running'",
  );
  const cancel = db.prepare(
    "UPDATE builds SET cancel=1,status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'running' END,log=CASE WHEN status='queued' THEN 'Cancelled before compiler started' ELSE 'Cancellation requested' END WHERE owner=? AND id=? AND status IN ('queued','running')",
  );
  const recover = db.prepare(
    "UPDATE builds SET status='interrupted',log='Compiler interrupted; not replayed' WHERE status='running'",
  );
  return {
    add(owner, request) {
      db.exec("BEGIN IMMEDIATE");
      try {
        let job = prior.get(owner, request);
        if (!job) {
          const id = randomUUID();
          add.run(id, owner, request);
          job = own.get(owner, id);
        }
        db.exec("COMMIT");
        return job;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    take: () => take.get()?.id,
    read: (owner, id) => own.get(owner, id),
    row: (id) => row.get(id),
    note: (id, message) => note.run(message, id),
    finish: (id, status, message, exit) =>
      finish.run(status, message, exit, id),
    cancel(owner, id) {
      cancel.run(owner, id);
      return own.get(owner, id);
    },
    recover: () => recover.run(),
    close: () => db.close(),
  };
}

async function main() {
  const heartbeat = process.argv[2];
  if (!heartbeat) throw new Error("Missing isolated preview storage");
  const stateRoot = dirname(heartbeat);
  const control =
    await require("./background-runner-preview-store.cjs").openBackgroundRunnerPreview(
      join(stateRoot, "preview-jobs.sqlite"),
    );
  const arg = process.argv[3];
  if (arg) {
    if (
      !["enable", "disable", "state"].includes(arg) ||
      process.argv.length !== 4
    )
      throw new Error("Unsupported control");
    if (arg !== "state") await control.setEnabled(arg === "enable");
    console.log((await control.enabled()) ? "enabled" : "disabled");
    await control.close();
    return;
  }
  // Approval comes from the test owner on disk, never from MCP or a build job.
  const approved = JSON.parse(
    readFileSync(join(stateRoot, "approved-build.json"), "utf8"),
  );
  const project = realpathSync(approved.project);
  const config = realpathSync(join(project, "tsconfig.json"));
  const compiler = realpathSync(
    join(project, "node_modules", "typescript", "lib", "tsc.js"),
  );
  const rel = relative(project, config);
  if (
    rel !== "tsconfig.json" ||
    isAbsolute(rel) ||
    basename(compiler) !== "tsc.js" ||
    !statSync(compiler).isFile()
  )
    throw new Error("Invalid fixed TypeScript build profile");
  const store = openBuildStore(join(stateRoot, "fixed-build.sqlite"));
  store.recover();
  let active;
  const tick = async () => {
    if (active) {
      if (!active.cancelSent && store.row(active.id)?.cancel) {
        active.cancelSent = active.child.kill("SIGTERM");
      }
      return;
    }
    if (!(await control.enabled())) {
      clearInterval(timer);
      store.close();
      await control.close();
      return;
    }
    const id = store.take();
    if (!id) return;
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid fixture job ID");
    const buildRoot = join(stateRoot, "builds", id);
    mkdirSync(buildRoot, { recursive: true, mode: 0o700 });
    const child = spawn(
      process.execPath,
      [compiler, "-p", config, "--outDir", buildRoot, "--pretty", "false"],
      { cwd: project, shell: false, stdio: ["ignore", "pipe", "pipe"] },
    );
    const job = { child, id, cancelSent: false, diagnostic: "" };
    active = job;
    const diagnostic = (chunk) => {
      const match = /error TS[0-9]+/.exec(String(chunk));
      if (match) {
        job.diagnostic = match[0];
        store.note(id, "Compiler reported " + match[0]);
      }
    };
    child.stdout.on("data", diagnostic);
    child.stderr.on("data", diagnostic);
    child.once("error", () => {
      store.finish(id, "failed", "Could not start TypeScript compiler", null);
    });
    child.once("close", (code, signal) => {
      if (job.cancelSent && signal === "SIGTERM")
        store.finish(
          id,
          "cancelled",
          "Compiler stopped after cancellation",
          null,
        );
      else if (code === 0)
        store.finish(
          id,
          "complete",
          "TypeScript build finished successfully",
          0,
        );
      else
        store.finish(
          id,
          "failed",
          job.diagnostic || "TypeScript build exited unsuccessfully",
          code,
        );
      active = undefined;
    });
  };
  const timer = setInterval(tick, 50);
}
module.exports = { openBuildStore };
if (require.main === module) void main();
