import { test,expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp,rm,copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {join} from "node:path";
import {snapshotLimit} from "../control-plane/plans";
import {managementRequest,type ManagementGrant} from "../host-agent/export";
import {promote,transfer,worker} from "../host-agent/restore-import";
import {importStatus} from "../host-agent/import";

test("plan budgets fail closed",()=>{
  expect(snapshotLimit("free")).toBe(500000000);
  expect(snapshotLimit("prepaid")).toBe(5000000000);
  expect(snapshotLimit("pro")).toBe(25000000000);
  expect(snapshotLimit("enterprise","75000000000")).toBe(75000000000);
  expect(()=>snapshotLimit("unknown")).toThrow();
  expect(()=>snapshotLimit("enterprise","0")).toThrow();
});

test("multipart import enforces owner, quota, offsets, final hash and target mode",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vein-parts-"));
  await Bun.write(dir+"/db","live");
  const tenant=crypto.randomUUID(),operation=crypto.randomUUID();
  const sha=new Bun.CryptoHasher("sha256").update("abcdef").digest("hex");
  let installed="";
  async function part(offset:number,body:string,scope:ManagementGrant["scope"]="owner",limit=6){
    const req=new Request("https://example.test/v1/snapshot/import?offset="+offset,{method:"POST",body,headers:{
      authorization:"Bearer owner","x-vein-sha256":sha,"x-vein-tenant-id":tenant}});
    return managementRequest(req,async()=>({tenant,scope,file:dir+"/db",lineage:"x",active:()=>true,
      importPolicy:{action:"import",limit,operation,bytes:6,replace:false},
      importRuntime:{path:dir+"/temp",activate:async()=>{},install:async(file,replace)=>{
        expect(replace).toBeFalse();installed=await Bun.file(file).text();return true;
      }},dispatch:async()=>new Response()}));
  }
  try{
    for(const role of ["read","write"] as const)expect((await part(0,"abc",role)).status).toBe(403);
    expect((await part(0,"abc","owner",5)).status).toBe(413);
    expect((await part(0,"wrong!")).status).toBe(400);
    expect((await part(0,"abc")).status).toBe(202);
    expect((await part(1,"def")).status).toBe(409);
    expect(installed).toBe("");
    expect((await part(3,"def")).status).toBe(202);
    for(let i=0;i<50 && !installed;i++)await Bun.sleep(10);
    expect(installed).toBe("abcdef");
    expect(await importStatus(tenant,operation).json()).toMatchObject({state:"paused"});
    expect(importStatus(tenant,crypto.randomUUID()).status).toBe(404);
  }finally{await rm(dir,{recursive:true,force:true});}
});

function fixture(file:string,tag:string){
 const db=new Database(file);
 db.exec("create table runs(id text primary key,env,fn_id,status,run_after_ms,claimed_at_ms,claim_gen);create table functions(id,env,debounce_json,batch_events_json);create table run_claims(id);");
 for(const table of "apps events function_events event_waiters cron_state throttle_buckets realtime_messages grouped_event_keys event_runs event_counter".split(" "))db.run("create table "+table+"(id)");
 if(tag)db.run("insert into runs values(?, 'prod','fn','QUEUED',0,0,1)",[tag]);
 db.close();
}
test("a failed boot rolls back rows with lineage and replay cursor intact",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"vein-restore-"));
 const file=dir+"/live",source=dir+"/source",backup=dir+"/backup";
 try{
   fixture(file,"old");fixture(source,"new");
   const db=new Database(file);
   db.exec("create table cloud_identity as select 'local' as tenant;create table cloud_replay as select 42 as seq");
   db.close();
   expect(()=>transfer(file,source,"clone")).toThrow();
   let boots=0;
   const ok=await promote({active:()=>true,snapshot:()=>copyFile(file,backup),stop:async()=>{},start:async()=>{},healthy:async()=>++boots>1},"engine",true,
     mode=>worker(file,mode==="rollback"?backup:source,mode,process.getuid!(),()=>true));
   expect(ok).toBeFalse();expect(boots).toBe(2);
   const live=new Database(file);
   expect(live.query("select id from runs").values()).toEqual([["old"]]);
   expect(live.query("select tenant,seq from cloud_identity,cloud_replay").values()).toEqual([["local",42]]);
   transfer(file,source,"replace");
   expect(()=>live.run("update runs set status='RUNNING'")).toThrow();
   transfer(file,"","activate");
   live.run("update runs set status='RUNNING'");
   expect(live.query("select id from runs").values()).toEqual([["new"]]);
   live.close();
 }finally{await rm(dir,{recursive:true,force:true});}
});
