import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { createHub } from "../../out/server/hub.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import runner from "../../out/extension/background-runner-sync.cjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createRunnerHttp } from "../../out/server/background-runner-http.js";
import { openRunnerLedger } from "../../out/server/background-runner-ledger.js";

test("runner transport has separate enrollment, progress and ownership", async (t) => {
  const deviceKey=randomBytes(32).toString("base64url");
  let active=true;
  const ledger=openRunnerLedger(":memory:",()=>active);
  const routes=createRunnerHttp(ledger,(key)=>key===deviceKey && active ? {account:"owner",device:"pc"} : undefined);
  const server=createServer(async (req,res)=>{
    if (!await routes(req,res)) {res.writeHead(404);res.end();}
  }).listen(0,"127.0.0.1");
  t.after(()=>new Promise<void>(resolve=>server.close(()=>{ledger.close();resolve();})));
  await once(server,"listening");
  const address=server.address();
  assert.ok(address&&typeof address!=="string");
  const call=(path:string,key:string,body?:object)=>fetch("http://127.0.0.1:"+address.port+"/runner/"+path,{
    method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json"},
    ...(body ? {body:JSON.stringify(body)} : {}),signal:AbortSignal.timeout(2000),
  });
  const a=await call("enroll",deviceKey);
  assert.equal(a.status,200);
  const credential=(await a.json() as {token:string}).token;
  assert.equal((await call("poll",deviceKey)).status,401);
  assert.equal((await call("enroll",credential)).status,401);
  const job=ledger.submit("owner","pc","demo-1","validate_sample_data")!;
  const delivery=await call("poll",credential);
  assert.equal(delivery.status,200);
  assert.deepEqual(await delivery.json(),{jobs:[{id:job.id,status:"queued",operation:"validate_sample_data"}]});
  const payload={id:job.id,status:"running",seq:1,percent:10,output:"started"};
  assert.equal((await call("report",credential,{...payload,command:"unexpected"})).status,400);
  assert.equal((await call("report",credential,{...payload,output:"x".repeat(5000)})).status,400);
  assert.equal((await call("report",credential,payload)).status,200);
  assert.equal((await call("report",credential,payload)).status,200);
  assert.equal(ledger.result("owner",job.id)?.percent,10);
  active=false;
  assert.equal((await call("poll",credential)).status,401);
  assert.equal((await call("report",credential,payload)).status,401);
});

test("a real HTTP disconnect and server restart do not interrupt bundled validation or duplicate work", async () => {
  const root=mkdtempSync(join(tmpdir(),"hooshix-runner-network-"));
  const file=join(root,"hub.sqlite");
  let ledger=openRunnerLedger(file);
  const credential=ledger.issue("owner","pc")!;
  const job=ledger.submit("owner","pc","one","validate_sample_data")!;
  let port=0;
  let server:ReturnType<typeof createServer> | undefined;
  async function start() {
    const route=createRunnerHttp(ledger,()=>undefined);
    server=createServer(async (req,res)=>{
      if (!await route(req,res)) {res.writeHead(404);res.end();}
    }).listen(0,"127.0.0.1");
    await once(server,"listening");
    const addr=server.address();
    assert.ok(addr&&typeof addr!=="string");
    port=addr.port;
  }
  async function stop() {
    if (!server) return;
    const instance=server;server=undefined;
    await new Promise<void>(resolve=>instance.close(()=>resolve()));
  }
  const local=runner.openRunnerSync(join(root,"device.sqlite"),async(route,body)=>{
    const response=await fetch("http://127.0.0.1:"+port+"/runner/"+route,{
      method:"POST",headers:{authorization:"Bearer "+credential,"content-type":"application/json"},
      ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(2000),
    });
    if(!response.ok)throw new Error("runner_request_failed");
    return response.json();
  });
  try {
    await start();
    await local.sync();
    assert.equal(ledger.result("owner",job.id)?.status,"running");
    await stop();
    ledger.close();
    for(let i=0;i<10;i++)local.advanceBundledValidation();
    assert.equal(local.state(job.id)?.status,"complete");
    await assert.rejects(local.sync());
    ledger=openRunnerLedger(file);
    await start();
    await local.sync();
    assert.deepEqual({...ledger.result("owner",job.id)},{
      id:job.id,status:"complete",seq:11,percent:100,output:"Validated 20000 of 20000 bundled rows",
    });
    await local.sync();
    assert.equal(local.state(job.id)?.seq,11);
    assert.deepEqual(ledger.submit("owner","pc","one","validate_sample_data"),job);
  } finally {
    local.close();
    await stop();
    ledger.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("the real hub provisions runner credentials only for its paired device", async (t) => {
  const keys=new Map([["valid-pair.a","alice"],["valid-pair.b","bob"]]);
  const hub=createHub({alice:"status-key-a",bob:"status-key-b"},{
    backgroundRunnerDb:":memory:",verifyPairToken:async token=>keys.get(token)??null,
  });
  const origin=await hub.listen();
  t.after(()=>hub.close());
  const call=(path:string,key:string)=>fetch(origin+path,{
    method:"POST",headers:{authorization:"Bearer "+key},signal:AbortSignal.timeout(2000),
  });
  assert.equal((await call("/runner/enroll",randomBytes(32).toString("base64url"))).status,401);
  const a=await call("/pair/oauth","valid-pair.a");
  assert.equal(a.status,200);
  const key=(await a.json() as {deviceToken:string}).deviceToken;
  const enrolled=await call("/runner/enroll",key);
  assert.equal(enrolled.status,200);
  const credential=(await enrolled.json() as {token:string}).token;
  assert.equal((await call("/runner/poll",key)).status,401);
  const job=hub.runnerJobs?.submit("alice","first","validate_sample_data")!;
  assert.ok(job.id);
  assert.equal(hub.runnerJobs?.result("bob",job.id),undefined);
  assert.equal((await call("/runner/poll",credential)).status,200);
  assert.equal((await call("/disconnect",key)).status,200);
  assert.equal((await call("/runner/poll",credential)).status,401);
});

test("MCP can start and read the authorized fixed Runner operation, but cannot forward commands", async (t) => {
  const hub=createHub({alice:"status-key",bob:"other-status"},{
    backgroundRunnerDb:":memory:",verifyPairToken:async token=>token==="fixture.token"?"alice":null,
  });
  const origin=await hub.listen();
  t.after(()=>hub.close());
  const hubCall=(route:string,key:string,body?:object)=>fetch(origin+route,{
    method:"POST",headers:{authorization:"Bearer "+key,...(body?{"content-type":"application/json"}:{})},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(2000),
  });
  const pair=await hubCall("/pair/oauth","fixture.token");
  assert.equal(pair.status,200);
  const deviceKey=(await pair.json() as {deviceToken:string}).deviceToken;
  const enrollment=await hubCall("/runner/enroll",deviceKey);
  const runner=(await enrollment.json() as {token:string}).token;
  const issuer="https://hooshix-runner-test.invalid",resource=issuer+"/mcp";
  const {publicKey,privateKey}=await generateKeyPair("ES256");
  const mcp=createMcpServer({issuer,resource,allowedSubjects:["alice","bob"],resolveKey:async()=>publicKey,services:{hub}}).listen(0,"127.0.0.1");
  await once(mcp,"listening");
  t.after(()=>new Promise<void>(resolve=>mcp.close(()=>resolve())));
  const address=mcp.address();
  assert.ok(address&&typeof address!=="string");
  const mcpPort=address.port;
  const token=(sub:string,scope:string)=>new SignJWT({scope}).setProtectedHeader({alg:"ES256",typ:"at+jwt"})
    .setIssuer(issuer).setAudience(resource).setSubject(sub).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  const scoped=await token("alice","mcp:status:read mcp:runner:run");
  const ordinary=await token("alice","mcp:status:read");
  const other=await token("bob","mcp:status:read mcp:runner:run");
  async function rpc(method:string,params:object,credential=scoped) {
    const reply=await fetch("http://127.0.0.1:"+mcpPort+"/mcp",{
      method:"POST",headers:{authorization:"Bearer "+credential,"content-type":"application/json",accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(2000),
    });
    assert.equal(reply.status,200);
    return (await reply.json() as {result:any}).result;
  }
  const visible=(await rpc("tools/list",{})).tools as {name:string}[];
  assert.ok(visible.some(t=>t.name==="start_background_job"));
  const notVisible=(await rpc("tools/list",{},ordinary)).tools as {name:string}[];
  assert.equal(notVisible.some(t=>t.name==="start_background_job"),false);
  for (const name of ["background_job_list", "background_job_logs"]) {
    assert.ok(visible.some(t=>t.name===name));
    assert.equal(notVisible.some(t=>t.name===name),false);
  }
  const call=(name:string,args:object,c?:string)=>rpc("tools/call",{name,arguments:args},c);
  const bad=await call("start_background_job",{operation:"validate_sample_data",input:{requestId:"one",command:"unexpected"}});
  assert.equal(bad.isError,true);
  const input={operation:"validate_sample_data",input:{requestId:"one"}};
  const started=await call("start_background_job",input);
  const jobId=started.structuredContent.jobId;
  assert.ok(jobId);
  assert.equal((await call("start_background_job",input)).structuredContent.jobId,jobId);
  assert.equal((await call("background_job_result",{jobId},other)).isError,true);
  assert.equal((await hubCall("/runner/report",runner,{id:jobId,status:"running",seq:1,percent:10,output:"started"})).status,200);
  assert.equal((await hubCall("/runner/report",runner,{id:jobId,status:"complete",seq:2,percent:100,output:"validated"})).status,200);
  assert.equal((await call("background_job_result",{jobId})).structuredContent.status,"complete");
  assert.deepEqual((await call("background_job_list",{},other)).structuredContent,{jobs:[],nextBeforeJobId:null});
  assert.equal((await call("background_job_list",{beforeJobId:jobId},other)).isError,true);
  assert.equal((await call("background_job_logs",{jobId},other)).isError,true);
  assert.deepEqual((await call("background_job_logs",{jobId,limit:1})).structuredContent,{
    jobId,latest:{seq:2,status:"complete",percent:100,output:"validated"},
    reports:[{seq:2,status:"complete",percent:100,output:"validated"}],moreRetainedReports:true,
  });
  assert.equal((await call("background_job_logs",{jobId})).structuredContent.reports.length,2);
  const queued=(await call("start_background_job",{...input,input:{requestId:"cancel-queued"}})).structuredContent.jobId;
  assert.equal((await call("cancel_background_job",{jobId:queued},other)).isError,true);
  assert.equal((await call("cancel_background_job",{jobId:queued})).structuredContent.status,"cancelled");
  assert.equal((await hubCall("/runner/report",runner,{id:queued,status:"running",seq:1,percent:0,output:"started"})).status,409);
  const active=(await call("start_background_job",{...input,input:{requestId:"cancel-active"}})).structuredContent.jobId;
  assert.equal((await hubCall("/runner/report",runner,{id:active,status:"running",seq:1,percent:10,output:"started"})).status,200);
  assert.equal((await call("cancel_background_job",{jobId:active})).structuredContent.status,"cancelling");
  const poll=await hubCall("/runner/poll",runner);
  assert.deepEqual(await poll.json(),{jobs:[{id:active,status:"running",operation:"validate_sample_data",cancelRequested:true}]});
  assert.equal((await hubCall("/runner/report",runner,{id:active,status:"cancelled",seq:2,percent:10,output:"cancelled"})).status,200);
  assert.equal((await call("background_job_result",{jobId:active})).structuredContent.status,"cancelled");
  const first=(await call("background_job_list",{limit:1})).structuredContent;
  assert.deepEqual(first,{jobs:[{jobId:active,operation:"validate_sample_data",status:"cancelled",percent:10}],nextBeforeJobId:active});
  const next=(await call("background_job_list",{limit:2,beforeJobId:active})).structuredContent;
  assert.deepEqual(next.jobs.map((j:{jobId:string})=>j.jobId),[queued,jobId]);
  assert.equal(next.nextBeforeJobId,null);
});
