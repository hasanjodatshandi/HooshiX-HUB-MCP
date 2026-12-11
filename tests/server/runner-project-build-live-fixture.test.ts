import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import { createHub } from "../../out/server/hub.js";
import { openDeviceStore } from "../../out/server/device-store.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";
import { saveRunnerCredential } from "../../out/extension/background-runner-credential.cjs";
import { readNodeProjectApproval, saveNodeProjectApproval } from "../../out/extension/background-runner-project-grant.cjs";
import { runDirectLinuxBuild, runNodeBuildTest } from "../../out/extension/background-runner-project-profile.cjs";
import { openRunnerSync } from "../../out/extension/background-runner-sync.cjs";

const toolchain = process.env.HOOSHIX_RUNNER_TEST_TOOLCHAIN;
for (const mode of ["isolated", "direct-linux-v1"] as const) {
test("MCP project build crosses a real hub restart and reports once without an editor (" + mode + ")", {
  timeout: 25_000, skip: process.platform!=="linux" || !toolchain,
}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"hooshix-mcp-project-runner-"));
  const root=join(dir,"node-project"), storage=join(dir,"runner");
  await mkdir(root);await mkdir(storage,{mode:0o700});
  await writeFile(join(root,"package.json"),JSON.stringify({name:"runner-live-fixture",version:"1.0.0",
    scripts:{build:"node build.cjs",test:"node --test verify.cjs"}}));
  await writeFile(join(root,"source.txt"),"phase-five");
  const artifact = mode === "isolated" ? "/tmp/compiled" : "direct-compiled.txt";
  await writeFile(join(root,"build.cjs"),'const fs=require("node:fs");setTimeout(()=>fs.writeFileSync('+JSON.stringify(artifact)+',fs.readFileSync("source.txt","utf8")),900);');
  await writeFile(join(root,"verify.cjs"),'require("node:assert/strict").equal(require("node:fs").readFileSync('+JSON.stringify(artifact)+',"utf8"),"phase-five");');
  const projects=openProjectStore(join(dir,"projects.sqlite"));
  const owned=projects.create("owner",{name:"Node Fixture",goal:"Runner build",requestId:"own"});
  if(owned.kind!=="ok") assert.fail("Cannot make fixture project");
  const projectId=owned.project.id;
  const folders=createLocalProjectFolders();
  const folderGrantId=(await folders.select("test",projectId,root,"execute"))!;
  const db=join(dir,"devices.json");
  const owners={owner:"status-a",other:"status-b"};
  let hub:ReturnType<typeof createHub>|undefined, origin="";
  async function start(initialize=false){
    hub=createHub(owners,{backgroundRunnerDb:join(dir,"runner-db.sqlite"),
      deviceStore:openDeviceStore(db,Object.keys(owners),{initialize}),
      verifyPairToken:async proof=>proof==="test.owner"?"owner":null,
      projectExecution:projects.workspaces,bindProjectFolder:projects.workspaces.bind,
    });
    origin=await hub.listen();
  }
  async function stop(){const old=hub;hub=undefined;await old?.close();}
  t.after(async()=>{await stop();projects.close();await rm(dir,{recursive:true,force:true});});
  await start(true);
  async function post(path:string,token:string,body?:object,profile=false) {
    return fetch(origin+path,{method:"POST",headers:{authorization:"Bearer "+token,
      ...(profile?{"x-hooshix-runner-profile":"node-build-test-v1"}:{}),
      ...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{}),
      signal:AbortSignal.timeout(2000)});
  }
  const pair=await post("/pair/oauth","test.owner");
  assert.equal(pair.status,200);
  const device=(await pair.json()).deviceToken;
  assert.equal((await post("/project-folders/bind",device,{projectId,folderGrantId,mode:"execute"})).status,200);
  const enrolled=await post("/runner/enroll",device);
  assert.equal(enrolled.status,200);
  const credential=(await enrolled.json()).token;
  const issuer="https://runner-project-fixture.invalid", resource=issuer+"/mcp";
  await saveRunnerCredential(join(storage,"runner-credential.json"),credential,issuer);
  const key={projectId,folderGrantId};
  assert.equal(readNodeProjectApproval(storage,key,credential),undefined);
  assert.equal(await saveNodeProjectApproval(storage,key,root,toolchain!,issuer,()=>true,mode),true);
  assert.equal(readNodeProjectApproval(storage,key,"wrong"),undefined);
  assert.equal(readNodeProjectApproval(storage,{projectId,folderGrantId:projectId},credential),undefined);

  const {publicKey,privateKey}=await generateKeyPair("ES256");
  async function rpc(name:string,args:object,subject="owner"){
    const mcp=createMcpServer({issuer,resource,allowedSubjects:Object.keys(owners),resolveKey:async()=>publicKey,
      services:{hub,projects}}).listen(0,"127.0.0.1");
    await once(mcp,"listening");
    try {
      const address=mcp.address();
      assert.ok(address && typeof address!=="string");
      const token=await new SignJWT({scope:"mcp:status:read mcp:projects:read mcp:runner:run"})
        .setProtectedHeader({alg:"ES256",typ:"at+jwt"}).setIssuer(issuer).setAudience(resource)
        .setSubject(subject).setIssuedAt().setExpirationTime("2m").sign(privateKey);
      const response=await fetch("http://127.0.0.1:"+address.port+"/mcp",{method:"POST",headers:{
        authorization:"Bearer "+token,"content-type":"application/json",accept:"application/json, text/event-stream"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}}),
        signal:AbortSignal.timeout(2500)});
      assert.equal(response.status,200);
      return (await response.json()).result;
    }finally{await new Promise<void>(resolve=>mcp.close(()=>resolve()));}
  }
  const args={projectId,requestId:"fixture-live-one"};
  assert.equal((await rpc("start_project_build_test",args,"other")).isError,true);
  const queued=(await rpc("start_project_build_test",args)).structuredContent;
  assert.ok(queued.jobId);
  assert.equal((await rpc("start_project_build_test",args)).structuredContent.jobId,queued.jobId);
  assert.deepEqual(await (await post("/runner/poll",credential)).json(),{jobs:[]});

  let starts=0;
  let received:()=>void=()=>{};
  const working=new Promise<void>(resolve=>{received=resolve;});
  const runner=openRunnerSync(join(storage,"local.sqlite"),async(route,body)=>{
    const response=await post("/runner/"+route,credential,body,true);
    if(!response.ok) throw new Error("transport_unavailable");
    return response.json();
  },async(input,signal)=>{
    starts++;received();
    const approved=readNodeProjectApproval(storage,input,credential);
    assert.ok(approved);
    const options = {...approved,signal,remainsApproved:()=>Boolean(readNodeProjectApproval(storage,input,credential))};
    return options.mode === "direct-linux-v1" ? runDirectLinuxBuild(options) : runNodeBuildTest(options);
  });
  try {
    await runner.sync();
    assert.equal(hub?.runnerJobs?.result("owner",queued.jobId)?.status,"running");
    runner.advanceProjectProfiles();
    await working;
    await stop();
    for(let i=0;i<100 && runner.active();i++) await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(runner.state(queued.jobId)?.status,"complete");
    await assert.rejects(runner.sync());
    await start();
    await runner.sync();
    runner.advanceProjectProfiles();
    assert.equal(starts,1);
    const logs=await rpc("background_job_logs",{jobId:queued.jobId});
    assert.equal(logs.structuredContent.latest.percent,100);
    assert.deepEqual(logs.structuredContent.reports.map((report:{status:string})=>report.status),["running","complete"]);
    assert.equal((await rpc("background_job_logs",{jobId:queued.jobId},"other")).isError,true);
    assert.equal(await readFile(join(root,"source.txt"),"utf8"),"phase-five");
    if (mode === "direct-linux-v1") assert.equal(await readFile(join(root,artifact),"utf8"),"phase-five");
  } finally {await runner.stopProjectProfiles();runner.close();}
});
}
