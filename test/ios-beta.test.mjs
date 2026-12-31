import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { IosBeta } from "../dist-electron/ios-beta.js";

test("USB application, delayed approval, wireless updates and owner isolation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-beta-test-"));
  let owner = randomUUID();
  let packageBytes;
  let build = 5;
  let team = "AAAAAAAAAA";
  let corrupt = false;
  const id = randomUUID();
  const cloud = {
    getCachedUserId: () => owner,
    iosApply: async () => ({ id }),
    iosRelease: async (_id, download) => {
      if (!packageBytes) return { state: "pending" };
      const sha256 = createHash("sha256").update(packageBytes).digest("hex");
      return {
        state: "ready",
        release: {
          team,
          bundle: "com.copilotbridge.remote",
          version: "0.1." + build,
          build,
          sha256: corrupt ? "0".repeat(64) : sha256,
          expiresAt: new Date(Date.now() + 604800000).toISOString(),
          ipa: download ? packageBytes.toString("base64") : undefined,
        },
      };
    },
  };
  const beta = new IosBeta(cloud, dir, join(dir, "state.json"));
  t.after(async () => {
    beta.close();
    await rm(dir, { recursive: true, force: true });
  });
  const installs = [];
  let usb = "00008140-0123456789ABCDEF";
  beta.run = async (tool, args) => {
    if (args[0] === "list")
      return JSON.stringify({
        deviceList: [{ ConnectionType: "USB", ProductVersion: "27.0", ProductType: "iPhone17,1", Udid: usb }],
      });
    if (args[0] === "install") {
      assert.deepEqual(await readFile(args.at(-1).replace(/^--path=/, "")), packageBytes);
      installs.push(tool);
    }
    return "";
  };
  while (beta.status().busy) await delay(5);
  const act = (kind, node) => beta.perform({ kind, id, node });
  assert.match((await act("apply")).message, /等待审批/);
  packageBytes = Buffer.from("build5");
  await beta.tick();
  assert.deepEqual(installs, ["ios"]);
  usb = "00008140-0123456789ABCDE0";
  assert.match((await act("usb")).message, /所选/);
  assert.equal((await act("pair", "my-iphone")).phones[0].paired, true);
  await act("auto");
  build++;
  packageBytes = Buffer.from("build6");
  beta.nextWireless = 0;
  await beta.tick();
  assert.deepEqual(installs, ["ios", "roamrunctl"]);
  beta.nextWireless = 0;
  await beta.tick();
  corrupt = true;
  assert.match((await act("wireless")).message, /校验失败/);
  corrupt = false;
  team = "BBBBBBBBBB";
  assert.match((await act("wireless")).message, /签名身份/);
  assert.equal((await act("forget")).phones[0].auto, false);
  owner = randomUUID();
  assert.deepEqual((await act("wireless")).phones, []);
  assert.equal(installs.length, 2);
});

test("offline operation events survive restart and wait for the original account", async t => {
  const { IosJournal } = await import("../dist-electron/ios-journal.js");
  const dir = await mkdtemp(join(tmpdir(), "bridge-journal-"));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const path = join(dir,"events");
  const owner = randomUUID();
  let current = owner;
  let offline = true;
  const sent = [];
  const cloud = {
    getCachedUserId:()=>current,
    iosLogs:async events=>{
      if(offline)throw new Error("offline");
      sent.push(...events);
    }
  };
  const first = new IosJournal(cloud,path,"0.3.54");
  first.start("scan");
  first.event("ios.list","error","USB_TRUST");
  await first.flush();
  await delay(350);
  current=randomUUID();
  offline=false;
  const retry = new IosJournal(cloud,path,"0.3.54");
  await retry.flush();
  assert.equal(sent.length,0);
  current=owner;
  await retry.flush();
  await retry.flush();
  assert.equal(sent.length,2);
  assert.equal(sent[0].trace,sent[1].trace);
  assert.equal(sent[1].detail,"USB_TRUST");
});
