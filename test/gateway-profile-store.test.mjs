import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { parse, stringify } from "smol-toml";
import { GatewayProfileStore, originalProviderCompatibility } from "../dist-electron/gateway-profile-store.js";

test('repairs an already restored legacy Original configuration without login or a restart requirement',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'bridge-original-provider-repair-'));
 try {
  const original='# user settings\r\nmodel="gpt-6.1-sol"\r\n[features]\r\nfoo=true\r\n';
  const file=join(directory,'config.toml'),state=join(directory,'switch.json');await writeFile(file,original);
  await writeFile(state,JSON.stringify({original,existed:true,appliedHash:'legacy',active:false,pending:null,providerId:'copilot_bridge_desktop'}));
  const store=new GatewayProfileStore(directory,state,'missing-node',['missing-helper']);
  const status=await store.activate('original');assert.equal(status.activeProfile,'original');assert.equal(status.restartRequired,false);
  const repaired=await readFile(file,'utf8');assert.ok(repaired.startsWith(original));const provider=parse(repaired).model_providers.copilot_bridge_desktop;
  assert.deepEqual({...provider},{name:'OpenAI',wire_api:'responses',requires_openai_auth:true,supports_websockets:true});
  await store.activate('original');assert.equal(await readFile(file,'utf8'),repaired);
  await store.activate('bridge');assert.equal(parse(await readFile(file,'utf8')).model_providers.copilot_bridge_desktop.requires_openai_auth,false);
  await store.activate('original');assert.equal(await readFile(file,'utf8'),repaired);
 }finally{await rm(directory,{recursive:true,force:true})}
});

test('Original compatibility never overwrites a user provider or a different original service',()=>{
 const custom='model_provider="company"\n[model_providers.company]\nname="Company"\nbase_url="https://fixture.test"\n';
 assert.equal(originalProviderCompatibility(custom,'company'),custom);
 assert.equal(originalProviderCompatibility(custom,'copilot_bridge_desktop'),custom);
 const existing='model_provider="openai"\n[model_providers.copilot_bridge_desktop]\nname="User defined"\nbase_url="https://fixture.test"\n';
 assert.equal(originalProviderCompatibility(existing,'copilot_bridge_desktop'),existing);
});

test('repeated ON/OFF survives store recreation and retains original config and session files',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'bridge-two-mode-cycles-'));
  try{
    const file=join(directory,'config.toml'),state=join(directory,'switch.json');
    const original='# keep comments\r\nmodel="my-model"\r\n[features]\r\nfoo=true\r\n';
    await writeFile(file,original);await writeFile(join(directory,'session.jsonl'),'session unchanged');
    for(let i=0;i<8;i++){
      const store=new GatewayProfileStore(directory,state,'node',['helper']);
      assert.equal((await store.activate('bridge')).activeProfile,'bridge');
      assert.equal((await store.acknowledgeRestart()).restartRequired,false);
      const reopened=new GatewayProfileStore(directory,state,'node',['helper']);
      assert.equal((await reopened.activate('original')).pendingProfile,'original');
      assert.equal(await readFile(file,'utf8'),originalProviderCompatibility(original,'copilot_bridge_desktop'));
      assert.equal(await readFile(join(directory,'session.jsonl'),'utf8'),'session unchanged');
      await reopened.acknowledgeRestart();
    }
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('filesystem access failure preserves active snapshot and permits retry after repair',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'bridge-mode-write-failure-'));
  try{
    const home=join(directory,'home'),file=join(home,'config.toml'),state=join(directory,'switch.json');
    await mkdir(home);const original='model="my-model"\n';await writeFile(file,original);
    const store=new GatewayProfileStore(home,state,'node',['helper']);
    await store.activate('bridge');const applied=await readFile(file,'utf8');
    // A non-directory blocks config access; the active snapshot must remain intact.
    await rename(home,join(directory,'saved-home'));await writeFile(home,'blocks directory creation');
    await assert.rejects(store.activate('original'));
    assert.equal(JSON.parse(await readFile(state,'utf8')).active,true);
    await rm(home);await rename(join(directory,'saved-home'),home);
    assert.equal(await readFile(file,'utf8'),applied);
    assert.equal((await store.activate('original')).activeProfile,'original');
    assert.equal(await readFile(file,'utf8'),originalProviderCompatibility(original,'copilot_bridge_desktop'));
  }finally{await rm(directory,{recursive:true,force:true});}
});

test("upgrades old active Bridge retry policy and preserves original and external settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-retry-upgrade-"));
  try {
    const file=join(directory,"config.toml"),state=join(directory,"switch.json");
    const original='model="my-model"\n[features]\nfoo=true\n';
    await writeFile(file,original);
    const store=new GatewayProfileStore(directory,state,"node",["helper"]);
    await store.activate("bridge");await store.acknowledgeRestart();
    const old=(await readFile(file,"utf8")).replace(/^request_max_retries.*\n|^stream_max_retries.*\n|^stream_idle_timeout_ms.*\n/gm,"");
    const snapshot=JSON.parse(await readFile(state,"utf8"));snapshot.appliedHash=createHash("sha256").update(old).digest("hex");
    await writeFile(state,JSON.stringify(snapshot));await writeFile(file,old.replace('foo=true','foo=false'));
    assert.equal((await store.activate("bridge")).restartRequired,true);
    const updated=parse(await readFile(file,"utf8"));assert.equal(updated.features.foo,false);assert.equal(updated.model_providers.copilot_bridge_desktop.request_max_retries,0);
    await store.activate("original");assert.equal(parse(await readFile(file,"utf8")).features.foo,false);assert.equal(parse(await readFile(file,"utf8")).model_provider,undefined);
  } finally {await rm(directory,{recursive:true,force:true});}
});

test("switches gateway and preserves original config bytes with a native compatibility alias", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-gateway-"));
  try {
    const original = '# keep my comments\r\nmodel = "my-model"\r\nsandbox_mode = "workspace-write"\r\n[features]\r\nfoo = true\r\n';
    await writeFile(join(directory, "config.toml"), original);
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "C:\\runtime\\node.exe", ["C:\\bridge\\helper.js", "local-target"]);
    const active = await store.activate("bridge");
    assert.equal(active.restartRequired, true);
    const applied = await readFile(join(directory, "config.toml"), "utf8");
    const config = parse(applied);
    assert.equal(config.sandbox_mode, "workspace-write");
    assert.equal(config.model, "my-model");
    assert.equal(config.model_provider, "copilot_bridge_desktop");
    assert.equal(config.model_providers.copilot_bridge_desktop.auth.command, "C:\\runtime\\node.exe");
    assert.equal(config.model_providers.copilot_bridge_desktop.requires_openai_auth, false);
    assert.equal(config.model_providers.copilot_bridge_desktop.request_max_retries, 0);
    assert.equal(config.model_providers.copilot_bridge_desktop.stream_max_retries, 0);
    assert.match(applied, /keep my comments/);
    await store.acknowledgeRestart();
    assert.equal((await store.getStatus()).restartRequired, false);
    await writeFile(join(directory, "config.toml"), `${stringify(parse(applied))}\n`);
    await store.activate("original");
    const restored=await readFile(join(directory, "config.toml"), "utf8");
    assert.ok(restored.startsWith(original));
    assert.equal(restored, originalProviderCompatibility(original,'copilot_bridge_desktop'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("restores Original while preserving ChatGPT changes outside Bridge settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-gateway-conflict-"));
  try {
    const original = 'model = "my-model"\nmodel_provider = "openai"\n[features]\nfoo = true\n';
    await writeFile(join(directory, "config.toml"), original);
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "node", ["helper"]);
    await store.activate("bridge");
    const file = join(directory, "config.toml");
    const edited = parse(await readFile(file, "utf8"));
    edited.sandbox_mode = "workspace-write";
    edited.features.foo = false;
    await writeFile(file, stringify(edited));
    await store.activate("original");
    const restored = parse(await readFile(file, "utf8"));
    assert.equal(restored.model, "my-model");
    assert.equal(restored.model_provider, "openai");
    assert.equal(restored.sandbox_mode, "workspace-write");
    assert.equal(restored.features.foo, false);
    assert.equal(restored.model_providers.copilot_bridge_desktop.requires_openai_auth, true);
    assert.equal(restored.model_providers.copilot_bridge_desktop.base_url, undefined);
    assert.equal(restored.model_providers.copilot_bridge_desktop.auth, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("reuses a custom provider ID so existing custom-provider conversations can continue", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-gateway-custom-"));
  try {
    const original = 'model="gpt-5.5"\nmodel_provider="company"\n[model_providers.company]\nname="Company"\nbase_url="https://example.test/v1"\nwire_api="responses"\n[model_providers.other]\nname="Other"\nbase_url="https://other.test/v1"\nwire_api="responses"\n';
    await writeFile(join(directory, "config.toml"), original);
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "node", ["helper"]);
    await store.activate("bridge");
    const config = parse(await readFile(join(directory, "config.toml"), "utf8"));
    assert.equal(config.model_provider, "company");
    assert.equal(config.model_providers.company.base_url, "http://127.0.0.1:8787/v1");
    assert.equal(config.model_providers.other.base_url, "https://other.test/v1");
    await store.activate("original");
    assert.equal(await readFile(join(directory, "config.toml"), "utf8"), original);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("re-enabling Bridge repairs a changed gateway and preserves unrelated settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-gateway-settings-"));
  try {
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "node", ["helper"]);
    await store.activate("bridge");
    const file = join(directory, "config.toml");
    const edited = parse(await readFile(file, "utf8"));
    edited.model_reasoning_effort = "high";
    edited.projects = { 'C:\\work': { trust_level: "trusted" } };
    await writeFile(file, stringify(edited));
    assert.equal((await store.activate("bridge")).activeProfile, "bridge");
    edited.model_providers.copilot_bridge_desktop.base_url = "https://changed.test/v1";
    await writeFile(file, stringify(edited));
    const repaired = await store.activate("bridge");
    assert.equal(repaired.activeProfile, "bridge");
    assert.equal(repaired.restartRequired, true);
    assert.equal(parse(await readFile(file, "utf8")).model_providers.copilot_bridge_desktop.base_url, "http://127.0.0.1:8787/v1");
    await store.activate("original");
    const restored = parse(await readFile(file, "utf8"));
    assert.equal(restored.model_reasoning_effort, "high");
    assert.equal(restored.projects['C:\\work'].trust_level, "trusted");
    assert.equal(restored.model_providers.copilot_bridge_desktop.requires_openai_auth, true);
    assert.equal(restored.model_providers.copilot_bridge_desktop.base_url, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("writes the per-user model catalog and removes it when restoring Original", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-model-catalog-config-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    const catalog = join(directory, "bridge", "model-catalog.json");
    const original = 'model = "gpt-6.1-sol"\n[features]\nfoo = true\n';
    await writeFile(file, original);
    const store = new GatewayProfileStore(directory, state, "node", ["helper"], "http://127.0.0.1:8787/v1", catalog);
    await store.activate("bridge", "bailian/qwen4-max");
    const active = parse(await readFile(file, "utf8"));
    assert.equal(active.model, "bailian/qwen4-max");
    assert.equal(active.model_catalog_json, catalog);
    assert.equal(active.model_provider, "copilot_bridge_desktop");
    await store.acknowledgeRestart();
    await store.activate("original");
    const restored = parse(await readFile(file, "utf8"));
    assert.equal(restored.model, "gpt-6.1-sol");
    assert.equal(restored.model_catalog_json, undefined);
    assert.equal(restored.model_provider, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("accepts a model change made by the ChatGPT picker without losing the Bridge provider block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-model-picker-change-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    await writeFile(file, 'model = "gpt-6.1-sol"\n');
    const store = new GatewayProfileStore(directory, state, "node", ["helper"], "http://127.0.0.1:8787/v1", join(directory, "catalog.json"));
    await store.activate("bridge", "bailian/qwen4-max");
    await store.acknowledgeRestart();
    const edited = parse(await readFile(file, "utf8"));
    edited.model = "bailian/kimi-k3.1-pro";
    await writeFile(file, stringify(edited));
    const status = await store.activate("bridge");
    assert.equal(status.activeProfile, "bridge");
    const config = parse(await readFile(file, "utf8"));
    assert.equal(config.model, "bailian/kimi-k3.1-pro");
    assert.equal(config.model_provider, "copilot_bridge_desktop");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("upgrading an already active Bridge config adds the per-user catalog path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-catalog-upgrade-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    const catalog = join(directory, "bridge", "model-catalog.json");
    await writeFile(file, 'model = "gpt-6.1-sol"\n[features]\nfoo = true\n');
    const store = new GatewayProfileStore(directory, state, "node", ["helper"], "http://127.0.0.1:8787/v1", catalog);
    await store.activate("bridge", "bailian/qwen4-max");
    await store.acknowledgeRestart();
    // Simulate the 0.3.31 config: Bridge provider present, catalog path absent.
    const oldConfig = parse(await readFile(file, "utf8"));
    delete oldConfig.model_catalog_json;
    oldConfig.model = "gpt-6.1-sol";
    const oldText = `${stringify(oldConfig)}\n`;
    await writeFile(file, oldText);
    const snapshot = JSON.parse(await readFile(state, "utf8"));
    snapshot.appliedHash = createHash("sha256").update(oldText).digest("hex");
    await writeFile(state, JSON.stringify(snapshot));
    const upgraded = await store.reconcile("bailian/qwen4-max");
    assert.equal(upgraded.changed, true);
    const config = parse(await readFile(file, "utf8"));
    assert.equal(config.model_catalog_json, catalog);
    assert.equal(config.model, "bailian/qwen4-max");
    assert.equal(config.model_provider, "copilot_bridge_desktop");
    assert.equal(config.features.foo, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("restores the original custom provider even if ChatGPT removed the provider table", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-gateway-removed-table-"));
  try {
    const original = 'model="my-model"\nmodel_provider="company"\n[model_providers.company]\nname="Company"\nbase_url="https://company.test/v1"\nwire_api="responses"\n';
    await writeFile(join(directory, "config.toml"), original);
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "node", ["helper"]);
    await store.activate("bridge");
    const edited = parse(await readFile(join(directory, "config.toml"), "utf8"));
    delete edited.model_providers;
    edited.model_reasoning_effort = "high";
    await writeFile(join(directory, "config.toml"), stringify(edited));
    await store.activate("original");
    const restored = parse(await readFile(join(directory, "config.toml"), "utf8"));
    assert.equal(restored.model_provider, "company");
    assert.equal(restored.model_providers.company.base_url, "https://company.test/v1");
    assert.equal(restored.model_reasoning_effort, "high");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ChatGPT launch-time runtime edits never re-arm the restart prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-launch-runtime-edit-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    await writeFile(file, [
      'model = "gpt-6.1-sol"',
      "",
      "[mcp_servers.node_repl.env]",
      'SKY_CUA_NATIVE_PIPE_DIRECTORY = "\\\\\\\\.\\\\pipe\\\\codex-computer-use-old"',
      "",
    ].join("\n"));
    const store = new GatewayProfileStore(directory, state, "node", ["helper"]);
    await store.activate("bridge", "my-model");
    await store.acknowledgeRestart();
    assert.equal((await store.getStatus()).restartRequired, false);

    // The official client regenerates this value on every launch.
    const edited = parse(await readFile(file, "utf8"));
    edited.mcp_servers.node_repl.env.SKY_CUA_NATIVE_PIPE_DIRECTORY = "\\\\.\\pipe\\codex-computer-use-new";
    await writeFile(file, stringify(edited));
    const first = await store.reconcile("my-model");
    assert.equal(first.changed, false);
    assert.equal(first.status.restartRequired, false);
    const second = await store.reconcile("my-model");
    assert.equal(second.changed, false);
    assert.equal(second.status.restartRequired, false);
    assert.equal(
      parse(await readFile(file, "utf8")).mcp_servers.node_repl.env.SKY_CUA_NATIVE_PIPE_DIRECTORY,
      "\\\\.\\pipe\\codex-computer-use-new",
    );

    // The accepted client edit is part of the original config when switching OFF.
    await store.activate("original");
    assert.equal(
      parse(await readFile(file, "utf8")).mcp_servers.node_repl.env.SKY_CUA_NATIVE_PIPE_DIRECTORY,
      "\\\\.\\pipe\\codex-computer-use-new",
    );
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Bridge-owned provider edits still require exactly one restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-owned-provider-edit-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    await writeFile(file, 'model = "gpt-6.1-sol"\n[features]\nfoo = true\n');
    const store = new GatewayProfileStore(directory, state, "node", ["helper"]);
    await store.activate("bridge", "my-model");
    await store.acknowledgeRestart();
    const edited = parse(await readFile(file, "utf8"));
    edited.model_providers.copilot_bridge_desktop.base_url = "https://changed.test/v1";
    await writeFile(file, stringify(edited));
    const reconciled = await store.reconcile("my-model");
    assert.equal(reconciled.changed, true);
    assert.equal(reconciled.status.restartRequired, true);
    assert.equal(parse(await readFile(file, "utf8")).model_providers.copilot_bridge_desktop.base_url, "http://127.0.0.1:8787/v1");
    assert.equal((await store.reconcile("my-model")).changed, false);
    await store.acknowledgeRestart();
    assert.equal((await store.reconcile("my-model")).changed, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("observed Bridge traffic clears its pending flag while original-mode restart stays pending", async () => {
 const directory=await mkdtemp(join(tmpdir(),"bridge-activity-"));
 try {
  const store=new GatewayProfileStore(directory,join(directory,"switch.json"),"node",["helper"]);
  await store.activate("bridge");
  const before=await readFile(join(directory,"config.toml"),"utf8");
  assert.equal((await store.acknowledgeBridgeActivity()).restartRequired,false);
  assert.equal(await readFile(join(directory,"config.toml"),"utf8"),before);
  await store.activate("original");
  const original=await store.acknowledgeBridgeActivity();
  assert.equal(original.pendingProfile,"original");assert.equal(original.restartRequired,true);
 } finally {await rm(directory,{recursive:true,force:true});}
});


test("activity acknowledgement cannot overwrite a concurrent switch to the original account",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"bridge-activity-switch-"));
 try {
  const store=new GatewayProfileStore(directory,join(directory,"switch.json"),"node",["helper"]);
  await store.activate("bridge");
  await Promise.all([store.acknowledgeBridgeActivity(),store.activate("original"),store.acknowledgeBridgeActivity()]);
  const result=await store.getStatus();assert.equal(result.activeProfile,"original");assert.equal(result.pendingProfile,"original");
 }finally{await rm(directory,{recursive:true,force:true});}
});


test("runtime edits require no snapshot synchronization and restore only connection fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-field-only-"));
  try {
    const file = join(directory, "config.toml"), state = join(directory, "switch.json");
    await writeFile(file, 'model = "original-model"\n[features]\nold_setting = true\n');
    const store = new GatewayProfileStore(directory, state, "node", ["helper"]);
    await store.activate("bridge", "cloud-model");
    await store.acknowledgeRestart();
    const before = await readFile(state, "utf8");
    assert.equal(Object.hasOwn(JSON.parse(before), "appliedHash"), false);
    for (let launch = 0; launch < 3; launch++) {
      const config = parse(await readFile(file, "utf8"));
      config.features = { runtime_generation: launch };
      config.model_providers.other = { base_url: "https://other.test/v1" };
      await writeFile(file, stringify(config));
      const result = await store.reconcile("cloud-model");
      assert.equal(result.changed, false);
      assert.equal(result.status.restartRequired, false);
      assert.equal(await readFile(state, "utf8"), before);
    }
    // Restore must also work before a polling reconcile observes the latest edit.
    const config = parse(await readFile(file, "utf8"));
    config.features.runtime_generation = 99;
    await writeFile(file, stringify(config));
    // Old releases' hashes must not affect restoration, even if they match.
    const legacy = JSON.parse(before);
    legacy.appliedHash = createHash("sha256").update(await readFile(file, "utf8")).digest("hex");
    await writeFile(state, JSON.stringify(legacy));
    await store.activate("original");
    const restored = parse(await readFile(file, "utf8"));
    assert.equal(restored.model, "original-model");
    assert.equal(restored.features.runtime_generation, 99);
    assert.equal(Object.hasOwn(restored.features, "old_setting"), false);
    assert.equal(restored.model_providers.other.base_url, "https://other.test/v1");
    assert.equal(Object.hasOwn(restored, "model_catalog_json"), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("switching from Original to Cloud writes official DeepSeek as the official client default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-cloud-default-"));
  try {
    const file = join(directory, "config.toml");
    await writeFile(file, 'model = "original-model"\n');
    const store = new GatewayProfileStore(directory, join(directory, "switch.json"), "node", ["helper"]);
    const preferred = "deepseek/deepseek-flash";
    await store.activate("bridge", preferred);
    assert.equal(parse(await readFile(file, "utf8")).model, preferred);
    await store.activate("original");
    assert.equal(parse(await readFile(file, "utf8")).model, "original-model");
    await store.activate("bridge", preferred);
    assert.equal(parse(await readFile(file, "utf8")).model, preferred);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("startup repairs mismatched model and restores original on empty, missing or damaged catalogs",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"bridge-repair-"));
  try {
    const file=join(dir,"config.toml"),catalog=join(dir,"catalog.json");
    const store=new GatewayProfileStore(dir,join(dir,"switch.json"),"node",[],undefined,catalog);
    await writeFile(file,'model = "official"\n[features]\nkeep = true\n');
    for(const broken of ['{"models":[]}',null,'{bad']){
      await writeFile(catalog,JSON.stringify({models:[{slug:"authorized"}]}));
      await store.activate("bridge","stale");
      await store.repairCatalog();
      assert.equal(parse(await readFile(file,"utf8")).model,"authorized");
      if(broken)await writeFile(catalog,broken);else await rm(catalog);
      assert.equal((await store.repairCatalog()).activeProfile,"original");
      const config=parse(await readFile(file,"utf8"));
      assert.equal(config.model,"official");
      assert.equal(config.model_catalog_json,undefined);
      assert.equal(config.features.keep,true);
    }
  }finally{await rm(dir,{recursive:true,force:true});}
});
