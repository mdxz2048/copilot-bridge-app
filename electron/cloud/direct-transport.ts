import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { performance } from "node:perf_hooks";

export interface DirectTransport {
  activate(account: string, device: string): void;
  stop(): void;
  select(account: string|null, path: string, init: RequestInit): Promise<Response>|undefined;
}

type Options = {
  executable: string;
  gateway: string;
  account: string;
  device: string;
  takeKey(): string;
};

export function eligible(path: string, init: RequestInit): boolean {
  return (path === "/v1/models" && (init.method ?? "GET") === "GET" && init.body == null)
    || (path === "/v1/responses" && init.method === "POST" && typeof init.body === "string"
      && Buffer.byteLength(init.body) <= 64 * 1024 * 1024);
}

// One call owns a single request. A transport error never resubmits its body.
export function pipeRequest(socketPath: string, secret: string, path: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve,reject) => {
    if (!eligible(path,init)) throw new Error("Unsupported bridge operation");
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
    req.end(body);
  });
}

export class DirectBridge implements DirectTransport {
  private readonly options: Options;
  private active?: { child: ChildProcessWithoutNullStreams; pipe: string; secret:string; until:number };
  private retryAfter=0;
  constructor(options:Options) { this.options=options; }

  activate(account:string,device:string) {
    if(account!==this.options.account || device!==this.options.device){this.stop();return;}
    if(this.active || performance.now()<this.retryAfter)return;
    this.retryAfter=performance.now()+30_000;
    try {
      const nonce=randomBytes(32).toString("hex");
      const secret=randomBytes(32).toString("hex");
      const child=spawn(this.options.executable,["serve"],{
        windowsHide:true,stdio:"pipe",
        env:{
          SystemRoot:process.env.SystemRoot, APPDATA:process.env.APPDATA,
          LOCALAPPDATA:process.env.LOCALAPPDATA, USERPROFILE:process.env.USERPROFILE,
          TEMP:process.env.TEMP,TMP:process.env.TMP,
          HTTP_PROXY:process.env.HTTP_PROXY,HTTPS_PROXY:process.env.HTTPS_PROXY,
          BRIDGE_CONTROL:"https://net.mddxz.top",BRIDGE_GATEWAY:this.options.gateway,
          BRIDGE_GATEWAY_ID:process.env.BRIDGE_GATEWAY_ID,
          NO_PROXY:[process.env.NO_PROXY,"net.mddxz.top","derp.mddxz.top"].filter(Boolean).join(","),
        },
      });
      const active={child,secret,pipe:"\\\\.\\pipe\\bridge-"+nonce,until:0};
      this.active=active;
      const closed=()=>{if(this.active===active)this.active=undefined;};
      child.once("error",closed);
      child.once("exit",closed);
      child.stdin.on("error",()=>{if(this.active===active)this.stop();});
      child.stderr.resume();
      createInterface({input:child.stdout}).on("line",line=>{
        active.until=line==="direct"?performance.now()+12_000:0;
      });
      child.stdin.write(JSON.stringify({nonce,secret,account,device,key:this.options.takeKey()})+"\n");
    } catch { this.stop(); }
  }

  stop(){
    const active=this.active;
    this.active=undefined;
    if(!active)return;
    active.child.stdin.end();
    const timer=setTimeout(()=>{if(active.child.exitCode===null)active.child.kill();},5000);
    timer.unref();
    active.child.once("exit",()=>clearTimeout(timer));
  }

  select(account:string|null,path:string,init:RequestInit) {
    if(!account || !eligible(path,init))return;
    const device=new Headers(init.headers).get("x-device-id");
    if(!device)return;
    this.activate(account,device);
    const active=this.active;
    if(!active || active.until<=performance.now())return;
    return pipeRequest(active.pipe,active.secret,path,init).then(response=>{
      if(response.status>=500)active.until=0;
      return response;
    },err=>{active.until=0;throw err;});
  }
}
