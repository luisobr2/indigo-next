import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { auditArgs, photoResult, runPhotoTool } from "./catalog-photos.ts";
import type { McpIdentity } from "./token.ts";

process.env.SESSION_SECRET = randomBytes(48).toString("hex");
const user = { uid: 7, isAdmin: false, apiKey: "test", login: "test", groups: ["Indigo Decors / Office"] };
const code = "ID36-DD";
const data = Buffer.from("test content").toString("base64");
const sha256 = createHash("sha256").update("test content").digest("hex");
const ready = { draft_id: 7, state: "ready", code, color:"black", sha256, mime:"image/png" };
const stage = { code, color: "black", image_base64:data };

function fixture() {
  const writes: {method:string; args:unknown[]}[] = [];
  const status = { design_id: 22 as number|null, allowed_colors:false, published:true,
    photos: [{attachment_id:17, name:"door.png", checksum:"A"}] };
  async function rpc<T>(method:string, args:unknown[]) {
    if (method === "catalog_status") return status as T;
    if (method === "catalog_result") return ready as T;
    writes.push({method,args});
    return { draft_id: 19, state:"queued" } as T;
  }
  const run = async (tool:string,args:Record<string,unknown>,id:McpIdentity=user) =>
    await runPhotoTool(tool,args,id,1000,rpc) as Record<string,unknown>;
  return {run,writes,status};
}

test("photo tools reject an internal non-office user before RPC", async () => {
  const {run,writes}=fixture();
  await assert.rejects(run("stage_catalog_photo",stage,{...user,groups:["Indigo Decors / Painter"]}),/PERMISO/);
  assert.equal(writes.length,0);
});

test("stage binds the exact image, user and code. No design needed",async()=>{
  const {status,run,writes}=fixture();
  status.design_id=null;
  const {confirm}=await run("stage_catalog_photo",stage);
  await assert.rejects(run("stage_catalog_photo",{...stage,confirm,image_base64:"YQ=="}),/CONFIRMACION/);
  await assert.rejects(run("stage_catalog_photo",{...stage,confirm},{...user,uid:9}),/CONFIRMACION/);
  assert.equal(writes.length,0);
  await run("stage_catalog_photo",{...stage,confirm});
  assert.deepEqual(writes,[{method:"catalog_stage",args:[code,"black",data,false]}]);
});

test("reject missing or ambiguous source; confirm is bound to catalog photo checksum",async()=>{
  const {status,run,writes}=fixture();
  await assert.rejects(run("stage_catalog_photo",{...stage,attachment_id:17}),/ENTRADA/);
  await assert.rejects(run("stage_catalog_photo",{code,color:"black",attachment_id:98}),/ENTRADA/);
  const args={code,color:"black",attachment_id:17};
  const {confirm}=await run("stage_catalog_photo",args);
  status.photos[0].checksum="B";
  await assert.rejects(run("stage_catalog_photo",{...args,confirm}),/CONFIRMACION/);
  assert.equal(writes.length,0);
});

test("generation preview free; confirmation queues only one requested finish",async()=>{
  const {run,writes}=fixture();
  const args={source_id:7,color:"white"};
  const {confirm}=await run("generate_catalog_finish",args);
  assert.equal(writes.length,0);
  await assert.rejects(run("generate_catalog_finish",{...args,color:"bronze",confirm}),/CONFIRMACION/);
  const result=await run("generate_catalog_finish",{...args,confirm});
  assert.equal(result.draft_id,19);
  assert.deepEqual(writes,[{method:"catalog_generate",args:[7,"white",""]}]);
});

test("save binds the resolved design and prevents implicit publication", async()=>{
  const {status,run,writes}=fixture();
  const {confirm}=await run("save_catalog_photo",{draft_id:7});
  status.photos[0].checksum="changed";
  await assert.rejects(run("save_catalog_photo",{draft_id:7,confirm}),/CONFIRMACION/);
  status.design_id=null;
  await assert.rejects(run("save_catalog_photo",{draft_id:7}),/ENTRADA/);
  const args={draft_id:7,create_product:true};
  const preview=await run("save_catalog_photo",args);
  assert.match(String(preview.message),/precio 0/);
  assert.equal(writes.length,0);
  await run("save_catalog_photo",{...args,confirm:preview.confirm});
  assert.deepEqual(writes,[{method:"catalog_save",args:[7,0,sha256,true]}]);
});

test("image is a native MCP block and input, detail and confirmation stay out of audit logs",()=>{
  const content=photoResult({...ready,image:data});
  assert.equal(content[0].type,"text");
  assert.equal(JSON.stringify(content[0]).includes(data),false);
  assert.deepEqual(content[1],{type:"image",data,mimeType:"image/png"});
  assert.deepEqual(auditArgs("stage_catalog_photo",{...stage,detail:"private",confirm:"hidden"}),{code,color:"black"});
});

test("public fallback photo or hidden product cannot pass verification",async t=>{
  const {run,status}=fixture();
  let body="different";
  t.mock.method(globalThis,"fetch",async()=>new Response(body,{headers:{"Content-Type":"image/png"}}));
  const verify=()=>run("verify_catalog_photo",{draft_id:7});
  assert.equal((await verify()).verified,false);
  body="test content";
  assert.equal((await verify()).verified,true);
  status.published=false;
  assert.equal((await verify()).verified,false);
});
