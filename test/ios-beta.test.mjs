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
  let expiry = Date.now() + 36 * 3600000;
  const id = randomUUID();
  const cloud = {
    getCachedUserId: () => owner,
    iosLookup: async () => ({ id: null }),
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
          expiresAt: new Date(expiry).toISOString(),
          ipa: download ? packageBytes.toString("base64") : undefined,
        },
      };
    },
  };
  const beta = new IosBeta(cloud, dir, join(dir, "state.json"));
  beta.prepare = undefined;
  t.after(async () => {
    beta.close();
    await rm(dir, { recursive: true, force: true });
  });
  const installs = [];
  let usb = "00008140-0123456789ABCDEF";
  let route = "USB";
  let connected = true;
  let present = true;
  beta.run = async (tool, args) => {
    if (args[0] === "list")
      return JSON.stringify({
        deviceList: connected ? [{ ConnectionType: route, ProductVersion: "26.6", ProductType: "iPhone17,1", Udid: usb }] : [],
      });
    if (args[0] === "apps") return present ? "com.copilotbridge.remote Bridge 0.1.5\n" : "";
    if (args[0] === "install") {
      assert.deepEqual(await readFile(args.at(-1).replace(/^--path=/, "")), packageBytes);
      installs.push(route);
    }
    return "";
  };
  while (beta.status().busy) await delay(5);
  const act = (kind) => beta.perform({ kind, id, token: beta.status().detected?.token });
  route = "Network";
  assert.equal((await act("scan")).failure, "USB_NONE");
  route = "USB";
  assert.ok((await act("scan")).detected);
  const original = usb;
  usb = "00008140-0123456789ABCDE0";
  assert.equal((await act("apply")).failure, "DEVICE_MISMATCH");
  usb = original;
  await act("scan");
  assert.match((await act("apply")).message, /等待审批/);
  packageBytes = Buffer.from("build5");
  route = "Network";
  await beta.tick();
  assert.deepEqual(installs, []);
  assert.equal(beta.status().phones[0].latestVersion, "0.1.5");
  route = "USB";
  await beta.tick();
  assert.deepEqual(installs, ["USB"]);
  usb = "00008140-0123456789ABCDE0";
  assert.match((await act("usb")).message, /所选/);
  usb = original;
  route = "Network";
  await beta.nearby();
  assert.equal(beta.status().phones[0].connection, "Network");
  assert.equal(beta.status().phones[0].wifiReady, true);
  build++;
  packageBytes = Buffer.from("build6");
  present = false;
  assert.equal((await act("update")).failure, "USB_REQUIRED");
  connected = false;
  assert.equal((await act("update")).failure, "WIFI_OFFLINE");
  connected = true;
  present = true;
  await act("auto");
  beta.nextCheck = 0;
  await beta.tick();
  assert.deepEqual(installs, ["USB", "Network"]);
  beta.nextCheck = 0;
  await beta.tick();
  assert.equal(installs.length, 2);
  route = "USB";
  expiry += 604800000;
  packageBytes = Buffer.from("renewal6");
  beta.nextCheck = 0;
  await beta.tick();
  assert.deepEqual(installs, ["USB", "Network", "USB"]);
  packageBytes = Buffer.from("build7");
  build++;
  corrupt = true;
  assert.match((await act("update")).message, /校验失败/);
  corrupt = false;
  team = "BBBBBBBBBB";
  assert.match((await act("update")).message, /签名身份/);
  assert.equal((await act("auto")).phones[0].auto, false);
  owner = randomUUID();
  assert.deepEqual((await act("update")).phones, []);
  assert.equal(installs.length, 3);
});

test("offline operation events survive restart and wait for the original account", async (t) => {
  const { IosJournal } = await import("../dist-electron/ios-journal.js");
  const dir = await mkdtemp(join(tmpdir(), "bridge-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events");
  const owner = randomUUID();
  let current = owner;
  let offline = true;
  const sent = [];
  const cloud = {
    getCachedUserId: () => current,
    iosLogs: async (events) => {
      if (offline) throw new Error("offline");
      sent.push(...events);
    },
  };
  const first = new IosJournal(cloud, path, "0.3.54");
  first.start("scan");
  first.event("ios.list", "error", "USB_TRUST");
  await first.flush();
  await delay(350);
  current = randomUUID();
  offline = false;
  const retry = new IosJournal(cloud, path, "0.3.54");
  await retry.flush();
  assert.equal(sent.length, 0);
  current = owner;
  await retry.flush();
  await retry.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].trace, sent[1].trace);
  assert.equal(sent[1].detail, "USB_TRUST");
});

test("USB scan reports distinct failures and clears stale state after recovery", async (t) => {
  const { toolFailure } = await import("../dist-electron/ios-beta.js");
  assert.equal(toolFailure({ code: 1 }, "dial tcp 127.0.0.1:27015: connectex"), "USB_SERVICE");
  assert.equal(toolFailure({ code: 1 }, "InvalidHostID"), "USB_TRUST");
  assert.equal(toolFailure({ code: 1 }, "failed getting values"), "USB_DETAILS");
  assert.equal(toolFailure({ code: 1 }, ""), "EXIT_1");
  const dir = await mkdtemp(join(tmpdir(), "ios-scan-"));
  const owner = randomUUID();
  const beta = new IosBeta(
    { getCachedUserId: () => owner, iosLookup: async () => ({ id: null }) },
    dir,
    join(dir, "state.json"),
  );
  beta.prepare = undefined;
  t.after(async () => {
    beta.close();
    await rm(dir, { recursive: true, force: true });
  });
  while (beta.status().busy) await delay(5);
  beta.run = async () => JSON.stringify({ deviceList: [] });
  const scan = () => beta.perform({ kind: "scan" });
  const first = await scan();
  assert.equal(first.failure, "USB_NONE");
  await delay(10);
  assert.ok((await scan()).finishedAt > first.finishedAt);
  beta.run = async () =>
    JSON.stringify({
      deviceList: [
        {
          ConnectionType: "USB",
          ProductVersion: "27.0",
          ProductType: "iPhone17,1",
          Udid: "00008140-0123456789ABCDEF",
        },
      ],
    });
  const recovered = await scan();
  assert.equal(recovered.failure, "");
  assert.match(recovered.message, /检测成功.*ABCDEF/);
  const id = randomUUID();
  beta.cloud.iosLookup = async (hash) => ({ id: hash.length === 64 ? id : null });
  beta.cloud.iosRelease = async () => ({ state: "signing" });
  const restored = await scan();
  assert.equal(restored.detected, undefined);
  assert.equal(restored.phones[0].state, "signing");
  assert.equal(restored.phones[0].id, id);
  assert.equal((await beta.perform({ kind: "wireless", id })).phones[0].version, undefined);
});

test("Windows setup skips healthy devices and handles Store and driver failures", async () => {
  const { prepareWindows } = await import("../dist-electron/ios-windows.js");
  const calls = [];
  let state = { app: true, service: true, connected: true, driver: "538.0.0.0", bad: false };
  const run = async (action) => {
    calls.push(action);
    if (action === "install") throw new Error("store confirmation required");
    return JSON.stringify(state);
  };
  assert.match(await prepareWindows(() => {}, run), /538.0.0.0/);
  assert.deepEqual(calls.splice(0), ["probe"]);
  state.bad = true;
  await assert.rejects(
    prepareWindows(() => {}, run),
    { code: "DRIVER_MISSING" },
  );
  assert.deepEqual(calls.splice(0), ["probe", "repair", "probe", "update"]);
  state = { app: false, service: false, connected: false, driver: "", bad: false };
  await assert.rejects(
    prepareWindows(() => {}, run),
    { code: "APPLE_MISSING" },
  );
  assert.deepEqual(calls, ["probe", "install", "probe", "store"]);
});
