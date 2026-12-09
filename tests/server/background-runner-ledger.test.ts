import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("runner results remain owner- and device-scoped and survive reopening", () => {
  const root=mkdtempSync(join(tmpdir(),"hooshix-ledger-"));
  const file=join(root,"runner.sqlite");
  let store=openRunnerLedger(file);
  try {
    const a=store.issue("alice","pc-a")!;
    const b=store.issue("bob","pc-b")!;
    assert.equal(store.issue("bob","pc-a"),undefined);
    assert.equal(store.submit("bob","pc-a","request","validate_sample_data"),undefined);
    assert.equal(store.submit("alice","pc-a","request","shell"),undefined);
    const job=store.submit("alice","pc-a","request","validate_sample_data")!;
    assert.deepEqual(store.submit("alice","pc-a","request","validate_sample_data"),job);
    assert.equal(store.result("bob",job.id),undefined);
    assert.deepEqual(store.poll(b),[]);
    assert.deepEqual(store.poll(a),[{ id:job.id,status:"queued",operation:"validate_sample_data"}]);
    const running={ status:"running",seq:1,percent:10,output:"started" } as const;
    assert.equal(store.report(b,job.id,running),false);
    assert.equal(store.report(a,job.id,running),true);
    assert.equal(store.report(a,job.id,running),true);
    store.close();
    store=openRunnerLedger(file);
    assert.equal(store.poll(a)?.[0]?.status,"running");
    assert.equal(store.report(a,job.id,{...running,seq:2,percent:5}),false);
    assert.equal(store.report(a,job.id,{status:"complete",seq:2,percent:100,output:"verified"}),true);
    assert.equal(store.report(a,job.id,{status:"failed",seq:3,percent:100,output:"bad"}),false);
    assert.equal(store.result("alice",job.id)?.output,"verified");
    assert.deepEqual(store.poll(a),[]);
    const a2=store.issue("alice","pc-a")!;
    assert.equal(store.poll(a),undefined);
    assert.deepEqual(store.poll(a2),[]);
    assert.equal(store.revoke("alice","pc-a"),true);
    assert.equal(store.poll(a2),undefined);
  } finally {store.close();rmSync(root,{recursive:true,force:true});}
});
