import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

export interface DirectTransport {
  activate(account: string, device: string): void;
  stop(): void;
  revoke?():Promise<void>;
  select(account: string|null, path: string, init: RequestInit): Promise<Response>|undefined;
}

type Options = {executable:string};
type NetworkRequest=import("./http-cloud-client.js").HttpCloudClient["networkRequest"];
type Status={mode:"https"|"relay"|"direct";latency:number|null;phase:"idle"|"starting"|"retry"|"ready";next:number;checked:number};
type Sample={mode:Status["mode"];latency:number|null;next:number;checked:number};
type Attempt = { mode: Status["mode"]; latencyMs: number | null; measuredAt: number; discovery: string; details?: unknown };
type Session={account:string;device:string;bindingId?:string;child?:ChildProcessWithoutNullStreams;timer?:NodeJS.Timeout;
  pipe:string;secret:string;confirmed:boolean;until:number;failures:number;sample?:Sample;fallbackSince?:number;relaySince?:number;active:number;bindingRejected?:boolean;
  attempts?: Attempt[]; uploadingAttempts?: boolean};
const routeLifetime = 16_000;
const renewAfter = 180_000;

export function eligible(path: string, init: RequestInit): boolean {
  return (path === "/v1/models" && (init.method ?? "GET") === "GET" && init.body == null)
    || (path === "/v1/responses" && init.method === "POST" && typeof init.body === "string"
      && Buffer.byteLength(init.body) <= 128 * 1024 * 1024); // Aligned with local Bridge, Pi gateway and Cloud /v1/responses.
}

// One call owns a single request. A transport error never resubmits its body.
export function pipeRequest(socketPath: string, secret: string, path: string, init: RequestInit, closed?:()=>void): Promise<Response> {
  return new Promise((resolve,reject) => {
    if (!eligible(path,init) && !(path==="/api/v1/network/confirm" && init.method==="POST")) throw new Error("Unsupported bridge operation");
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? Buffer.from(init.body) : undefined;
    headers.set("x-bridge-pipe", secret);
    headers.set("content-length", String(body?.length ?? 0));
    const req = request({
      socketPath, method:init.method ?? "GET", path, agent:false,
      headers:Object.fromEntries(headers.entries()), signal:init.signal ?? undefined,
    }, res => {
      try {
        const out = new Headers();
        for (const [name,value] of Object.entries(res.headers)) {
          if (value !== undefined && !["connection","transfer-encoding","set-cookie"].includes(name)) {
            out.set(name,Array.isArray(value)?value.join(", "):value);
          }
        }
        const status=res.statusCode ?? 502;
        const empty=[204,205,304].includes(status);
        if(empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>,{status,headers:out}));
      } catch(error) { res.destroy(); reject(error); }
    });
    req.on("error",reject);
    if(closed)req.once("close",closed);
    req.end(body);
  });
}

export class DirectBridge implements DirectTransport {
  private current?:Session;
  private send?:NetworkRequest;
  private route=DirectBridge.idle();
  private readonly options:Options;
  constructor(options:Options){this.options=options}
  configure(send:NetworkRequest){this.send=send}
  static idle():Status{return {mode:"https",latency:null,phase:"idle",next:0,checked:0}}
  status():Status{
    if(this.route.mode!=="https" && (!this.current || this.current.until<=Date.now()))
      return {...DirectBridge.idle(),phase:"retry"};
    return {...this.route};
  }
  activate(account:string,device:string){
    if(!this.send||!account||!device)return;
    if(this.current?.account===account&&this.current.device===device)return;
    this.stop();
    const s:Session={account,device,pipe:"",secret:"",confirmed:false,until:0,failures:0,active:0};
    this.current=s;
    void this.start(s).catch(()=>this.retry(s));
  }
  private async start(s:Session){
    if(this.current!==s)return;
    this.route={...DirectBridge.idle(),phase:"starting"};
    const {account,device}=s;
    const grant=await this.send!(account,device,"enroll",{}) as Record<string,string>;
    if(this.current!==s)return;
    if(!grant?.key||!grant.gateway||!grant.gatewayId||!grant.bindingId||!grant.challenge)throw Error("Incomplete network grant");
    s.bindingId=grant.bindingId;
    const nonce=randomBytes(32).toString("hex");
    s.pipe="\\\\.\\pipe\\bridge-"+nonce;
    s.secret=randomBytes(32).toString("hex");
    const child=s.child=spawn(this.options.executable,["serve"],{
      windowsHide:true,stdio:"pipe",
      env:{
        SystemRoot:process.env.SystemRoot, APPDATA:process.env.APPDATA,
        LOCALAPPDATA:process.env.LOCALAPPDATA, USERPROFILE:process.env.USERPROFILE,
        TEMP:process.env.TEMP,TMP:process.env.TMP,
        BRIDGE_CONTROL:"https://net.mddxz.top",BRIDGE_GATEWAY:grant.gateway,
        BRIDGE_GATEWAY_ID:grant.gatewayId,
      },
    });
    const fail=()=>this.retry(s);
    child.once("error",fail);child.once("exit",fail);child.stdin.on("error",fail);
    child.stderr.resume();
    const watch=()=>{
      clearTimeout(s.timer);
      s.timer=setTimeout(()=>{
        if(s.active===0)fail();
        else watch();
      },60_000);
      s.timer.unref();
    };
    watch();
    let pending=false;
    createInterface({input:child.stdout}).on("line",line=>{
      if(this.current!==s)return;
      if(!pending && /^node \d+$/.test(line)){
        pending=true;
        void this.send!(account,device,"confirm",{bindingId:s.bindingId,challenge:grant.challenge},
          (path,init)=>pipeRequest(s.pipe,s.secret,path,init)).then(()=>{
          if(this.current!==s)return;
          s.confirmed=true;
          this.updateRoute(s);
          this.uploadAttempts(s);
        },fail);
      }
      const attempt = /^attempt (direct|relay|fallback) (\d+) (\d+) (direct|derp|peer_relay|timeout|no_response)(?: (.{1,4096}))?$/.exec(line);
      if (attempt) {
        let details: unknown;
        if (attempt[5]) {
          try { details = JSON.parse(attempt[5]); } catch { return; }
        }
        const mode = attempt[1] === "direct" ? "direct" : attempt[1] === "relay" ? "relay" : "https";
        s.attempts = [...(s.attempts ?? []).slice(-2), {
          mode, latencyMs: mode === "https" ? null : Number(attempt[2]),
          measuredAt: Number(attempt[3]), discovery: attempt[4], details,
        }];
        this.uploadAttempts(s);
        return;
      }
      const m=/^route (direct|relay|fallback) (\d+) (\d+)$/.exec(line);
      if(!m)return;
      watch();
      const mode=m[1]==="direct"?"direct":m[1]==="relay"?"relay":"https";
      s.sample={mode,latency:mode==="https"?null:Number(m[2]),next:Number(m[3]),checked:Date.now()};
      this.updateRoute(s);
      this.uploadAttempts(s);
    });
    child.stdin.write(JSON.stringify({nonce,secret:s.secret,account,device,key:grant.key})+"\n");
    grant.key="";
  }
  private uploadAttempts(s: Session) {
    if (this.current !== s || !s.confirmed || s.uploadingAttempts || !s.attempts?.length) return;
    const attempts = s.attempts;
    s.uploadingAttempts = true;
    void this.send!(s.account, s.device, "attempts", attempts).then(() => {
      s.attempts = s.attempts?.filter(attempt => !attempts.includes(attempt));
    }).catch(() => {
      // The next health sample retries the pending attempts.
    }).finally(() => { s.uploadingAttempts = false; });
  }
  private updateRoute(s:Session){
    const sample=s.sample;
    if(!s.confirmed||!sample)return;
    if(s.bindingRejected){
      if(s.active===0)this.retry(s);
      return;
    }
    if(sample.mode==="relay"){
      s.relaySince??=sample.checked;
      if(sample.checked-s.relaySince>=600_000 && s.active===0){
        this.retry(s, true);
        return;
      }
    }else s.relaySince=undefined;
    if(sample.mode!=="https" && sample.checked+routeLifetime>Date.now()){
      s.until=sample.checked+routeLifetime;
      s.failures=0;
      s.fallbackSince=undefined;
      this.route={...sample,phase:"ready"};
      return;
    }
    s.until=0;
    s.fallbackSince??=sample.checked;
    if(Date.now()-s.fallbackSince>=renewAfter && s.active===0){
      this.retry(s);
      return;
    }
    this.route={...DirectBridge.idle(),phase:"retry",next:sample.next};
  }
  private retry(s:Session, renewRelay=false){
    if(this.current!==s)return;
    this.stop();
    const delay=renewRelay?0:Math.min(120000,30000*2**s.failures);
    const next:Session={account:s.account,device:s.device,pipe:"",secret:"",confirmed:false,until:0,failures:s.failures+1,bindingId:s.bindingId,active:0,attempts:s.attempts};
    this.current=next;
    this.route={...DirectBridge.idle(),phase:"retry",next:Date.now()+delay};
    next.timer=setTimeout(()=>void this.start(next).catch(()=>this.retry(next)),delay);
    next.timer.unref();
  }
  async revoke(){
    const s=this.current;
    this.stop();
    if(s?.bindingId)await this.send?.(s.account,s.device,"revoke",{bindingId:s.bindingId}).catch(()=>{});
  }
  stop(){
    const s=this.current;
    this.current=undefined;
    this.route=DirectBridge.idle();
    clearTimeout(s?.timer);
    const child=s?.child;
    if(!child||child.exitCode!==null)return;
    child.stdin.end();
    const timer=setTimeout(()=>{if(child.exitCode===null)child.kill()},5000);
    timer.unref();
    child.once("exit",()=>clearTimeout(timer));
  }
  select(account:string|null,path:string,init:RequestInit){
    const s=this.current;
    if(!s||s.account!==account||!eligible(path,init)||!s.confirmed||s.until<=Date.now()||init.signal?.aborted
      ||new Headers(init.headers).get("x-device-id")!==s.device)return;
    s.active++;
    return pipeRequest(s.pipe,s.secret,path,init,()=>{
      s.active--;
      if(s.bindingRejected && s.active===0)this.retry(s);
    }).then(res=>{
      if(this.current===s && res.status===403 && (res.headers.get("x-bridge-network-status")==="binding-rejected" || res.headers.get("content-length")==="0")){
        s.bindingRejected=true;
        s.until=0;
        this.route={...DirectBridge.idle(),phase:"retry"};
        if(s.active===0)this.retry(s);
      }
      if(res.status>=500)s.until=0;
      return res;
    },err=>{if(!init.signal?.aborted)s.until=0;throw err});
  }
}
