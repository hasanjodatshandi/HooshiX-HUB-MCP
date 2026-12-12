import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("Runner history stays bounded, durable and account-scoped; legacy latest reports stay visible", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-runner-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, "runner.db");
  const old = new DatabaseSync(dbPath);
  old.exec(
    "CREATE TABLE runner_jobs (id TEXT PRIMARY KEY, device TEXT NOT NULL, account TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL, seq INTEGER NOT NULL, percent INTEGER, output TEXT, UNIQUE(account,request)) STRICT",
  );
  old
    .prepare("INSERT INTO runner_jobs VALUES (?,?,?,?,?,?,?,?)")
    .run(
      "legacy",
      "first",
      "owner",
      "old",
      "complete",
      3,
      100,
      "legacy report",
    );
  old
    .prepare("INSERT INTO runner_jobs VALUES (?,?,?,?,?,?,?,?)")
    .run(
      "legacy-pending",
      "first",
      "owner",
      "old-pending",
      "queued",
      0,
      null,
      null,
    );
  old.close();
  const ledger = await openRunnerLedger(dbPath, undefined, () => true);
  const legacy = await ledger.logs("owner", "legacy", 16);
  assert.equal(legacy?.latest.output, "legacy report");
  assert.deepEqual(legacy?.reports, []);
  assert.equal(
    (await ledger.result("owner", "legacy-pending"))?.status,
    "interrupted",
  );
  const token = (await ledger.issue("owner", "first"))!;
  assert.deepEqual(await ledger.poll(token, true), []);
  const job = (await ledger.submit(
    "owner",
    "first",
    "bounded",
    "node_build_test_v1",
    {
      projectId: "321fbdcd-be51-4417-a293-9d8e6e5bb6da",
      folderGrantId: "5ade2969-f972-473d-a1fa-1fbd79c7a61e",
    },
  ))!;
  assert.ok(job && token);
  for (let seq = 1; seq <= 80; seq++) {
    const report = {
      status: "running" as const,
      seq,
      percent: seq,
      output: "stage " + seq,
    };
    assert.equal(await ledger.report(token, job.id, report), true);
    assert.equal(await ledger.report(token, job.id, report), true);
  }
  assert.equal(
    await ledger.report(token, job.id, {
      status: "running",
      seq: 80,
      percent: 80,
      output: "changed",
    }),
    false,
  );
  const last = (await ledger.logs("owner", job.id, 32))!;
  assert.equal(last.reports.length, 32);
  assert.deepEqual(
    last.reports.map((r) => r.seq),
    Array.from({ length: 32 }, (_, i) => 49 + i),
  );
  assert.equal(last.moreRetainedReports, true);
  assert.equal(await ledger.logs("other", job.id, 32), undefined);
  assert.equal(await ledger.list("other", 1, job.id), undefined);
  assert.equal(await ledger.logs("owner", job.id, 33), undefined);
  await ledger.close();

  const reopened = await openRunnerLedger(dbPath, undefined, () => true);
  try {
    assert.deepEqual(await reopened.logs("owner", job.id, 32), last);
    assert.equal((await reopened.list("owner", 1))?.jobs[0]?.jobId, job.id);
  } finally {
    await reopened.close();
  }
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      database
        .prepare("SELECT count(*) AS n FROM runner_job_reports WHERE id=?")
        .get(job.id)?.n,
      64,
    );
    assert.equal(
      database
        .prepare("SELECT min(seq) AS first FROM runner_job_reports WHERE id=?")
        .get(job.id)?.first,
      17,
    );
  } finally {
    database.close();
  }
});
