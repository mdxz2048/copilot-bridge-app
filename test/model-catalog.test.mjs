import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildModelCatalog, syncModelCatalog, cloudActivationModel } from "../dist-electron/model-catalog.js";

const ready=(id,extra={})=>({id,availability:"READY",supportsReasoningEffort:false,...extra});

test("builds a Codex catalog with explicit context, vision, reasoning and only ready models",()=>{
  const catalog=buildModelCatalog([
    ready("openai/gpt-6.1-sol",{displayName:"GPT-6.1 Sol",effectiveContextWindowPercent:100,contextWindow:1000000,supportsVision:true,supportsReasoningEffort:true}),
    ready("deepseek/deepseek-flash",{contextWindow:1048576}),
    {id:"bailian/glm-5.3",availability:"UNAVAILABLE",supportsReasoningEffort:false},
  ]);
  assert.equal(catalog.models.length,2);
  const entry=catalog.models[0];
  assert.equal(entry.slug,"openai/gpt-6.1-sol");
  assert.equal(entry.context_window,1000000);
  assert.equal(entry.max_context_window,1000000);
  assert.equal(entry.effective_context_window_percent,100);
  assert.equal(entry.supported_reasoning_levels.length,3);
  assert.deepEqual(entry.input_modalities,["text","image"]);
  assert.equal(entry.visibility,"list");
  assert.ok(entry.base_instructions.length>100);
  assert.equal(catalog.models[1].effective_context_window_percent,95);
  assert.deepEqual(catalog.models[1].supported_reasoning_levels,[]);
});

test("keeps a text-only model without image input",()=>{
  const catalog=buildModelCatalog([ready("openai/gpt-6.1-sol",{supportsVision:false})]);
  assert.deepEqual(catalog.models[0].input_modalities,["text"]);
  assert.equal(catalog.models[0].effective_context_window_percent,95);
});

test("writes only when the authorized catalog changes and stays idempotent",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"bridge-model-catalog-"));
  try{
    const path=join(directory,"nested","catalog.json");
    const first=await syncModelCatalog(path,[ready("openai/gpt-6.1-sol",{contextWindow:1000000,supportsReasoningEffort:true})]);
    assert.equal(first.changed,true);assert.equal(first.count,1);
    const text=await readFile(path,"utf8");assert.match(text,/"slug": "openai\/gpt-6.1-sol"/);
    const second=await syncModelCatalog(path,[ready("openai/gpt-6.1-sol",{contextWindow:1000000,supportsReasoningEffort:true})]);
    assert.equal(second.changed,false);assert.equal(second.hash,first.hash);
    const third=await syncModelCatalog(path,[ready("openai/gpt-6.1-sol",{contextWindow:1000000,supportsReasoningEffort:true}),ready("openai/gpt-6.3-astra",{contextWindow:1000000,supportsReasoningEffort:true})]);
    assert.equal(third.changed,true);
  }finally{await rm(directory,{recursive:true,force:true});}
});


test("Cloud activation prefers official DeepSeek and falls back only to available authorized models", () => {
  const preferred = "deepseek/deepseek-flash";
  assert.equal(cloudActivationModel([ready("openai/gpt-6.1-sol"), ready(preferred)]), preferred);
  assert.equal(cloudActivationModel([ready("openai/gpt-6.1-sol")]), "openai/gpt-6.1-sol");
  assert.equal(cloudActivationModel([ready(preferred, { availability: "UNAVAILABLE" }), ready("other")]), "other");
  assert.equal(cloudActivationModel([ready(preferred, { availability: "SETUP_REQUIRED" })]), null);
  assert.equal(cloudActivationModel([]), null);
});


test("Cloud default uses official DeepSeek API and excludes retired models even if cached", () => {
  const official = ready("deepseek/deepseek-flash");
  const preferred = ready("bailian/deepseek-v4.1-flash-1017");
  const other = ready("openai/gpt-6.1-sol");
  assert.equal(cloudActivationModel([other, official]), official.id);
  assert.equal(cloudActivationModel([other, official, preferred]), official.id);
  assert.equal(cloudActivationModel([preferred]), null);
  const catalog=buildModelCatalog([preferred,{...official,displayName:"DeepSeek V4.1 Flash 1214"}]);
  assert.deepEqual(catalog.models.map(m=>[m.slug,m.display_name]),[[official.id,"DeepSeek V4.1 Flash 1214"]]);
  assert.equal(cloudActivationModel([other, { ...preferred, availability: "UNAVAILABLE" }, official]), official.id);
  assert.equal(cloudActivationModel([other, { ...preferred, availability: "SETUP_REQUIRED" }, official]), official.id);
});

test("a live Bailian grant survives a Sol outage and an empty refresh cannot invalidate Codex", async()=>{
  const directory=await mkdtemp(join(tmpdir(),"bridge-sol-outage-"));
  try {
    const path=join(directory,"catalog.json");
    const sol=ready("openai/gpt-6.2-sol",{availability:"UNAVAILABLE"});
    const flash=ready("bailian/deepseek-v4.1-flash-1214");
    assert.equal(cloudActivationModel([sol,flash],sol.id),flash.id);
    assert.equal(cloudActivationModel([ready("other"),flash],flash.id),flash.id);
    assert.equal((await syncModelCatalog(path,[sol])).count,0);
    await assert.rejects(readFile(path),{code:"ENOENT"});
    assert.equal((await syncModelCatalog(path,[sol,flash])).count,1);
    const previous=await readFile(path,"utf8");
    assert.equal(JSON.parse(previous).models[0].slug,flash.id);
    assert.equal((await syncModelCatalog(path,[])).changed,false);
    assert.equal(await readFile(path,"utf8"),previous);
  }finally{await rm(directory,{recursive:true,force:true});}
});
