// Keep STUN on magicsock's actual UDP socket. Apply only to this build, never edit GOMODCACHE.
import { execFileSync } from "node:child_process";
import { cpSync, chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../tools/bridge-net/", import.meta.url));
const go = (...args) => execFileSync("go", args, {cwd,encoding:"utf8",stdio:["ignore","pipe","inherit"]});
const mod = JSON.parse(go("mod","download","-json","tailscale.com"));
if (mod.Version !== "v1.106.8") throw Error("Review STUN overlay for new tailscale version");
const dir = mkdtempSync(join(tmpdir(),"bridge-net-"));
const local = join(dir,"tailscale");
function patch(file, changes, extra="") {
  const original = join(local,file);
  let src = readFileSync(original,"utf8");
  for (const [before,after] of changes) {
    if (src.split(before).length !== 2) throw Error("Unexpected source: "+before);
    src = src.replace(before,after);
  }
  chmodSync(original,0o644);
  writeFileSync(original,src+extra);
}
try {
  cpSync(mod.Dir,local,{recursive:true});
  patch("wgengine/magicsock/magicsock.go",[
    ["endpoints, err := c.determineEndpoints(c.connCtx)",`probeCtx := c.connCtx
    if why == "explicit-debug" {
        probeCtx = netcheck.BridgeRetryContext(probeCtx)
    }
    endpoints, err := c.determineEndpoints(probeCtx)
    if why == "explicit-debug" {
        defer c.logf("bridge-retry-finished")
    }`],
    ["if c.wantEndpointsUpdate != why {",'if c.wantEndpointsUpdate != why && c.wantEndpointsUpdate != "explicit-debug" {']
  ]);
  patch("net/netcheck/netcheck.go",[
    ["plan = makeProbePlan(dm, ifState, last, preferredDERP)",`if ctx.Value(bridgeRetryKey{}) != nil && ifState.HaveV4 {
        plan = bridgeIPv4Plan(dm)
    } else {
        plan = makeProbePlan(dm, ifState, last, preferredDERP)
    }`],
    ["if !rs.probeWouldHelp(probe, node) {",`if probe.bridgeBackup && rs.anyUDP() {
        cancelSet()
        return
    }
    if !probe.bridgeAll && !rs.probeWouldHelp(probe, node) {`],
    ["type probe struct {","type probe struct {\n bridgeAll, bridgeBackup bool"],
    ["case <-rs.stopProbeCh:", "case <-bridgeStop(ctx, rs.stopProbeCh):"]
  ],readFileSync(join(cwd,"retry.go.inc"),"utf8"));
  if(process.argv[2]==="test") {
    cpSync(join(cwd,"retry_test.go.inc"),join(local,"net/netcheck/bridge_retry_test.go"));
  }
  const modfile=join(dir,"bridge.mod");
  cpSync(join(cwd,"go.mod"),modfile);
  cpSync(join(cwd,"go.sum"),join(dir,"bridge.sum"));
  go("mod","edit","-modfile",modfile,"-replace=tailscale.com="+local);
  const args=process.argv.slice(2);
  process.stdout.write(go(args.shift() || "build","-modfile",modfile,"-tags","ts_omit_logtail",...args));
} finally {
  rmSync(dir,{recursive:true,force:true});
}
