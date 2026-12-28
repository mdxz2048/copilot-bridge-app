import assert from "node:assert/strict";
import {test} from "node:test";
import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {eligible,pipeRequest,DirectBridge} from "../dist-electron/cloud/direct-transport.js";
import {HttpCloudClient} from "../dist-electron/cloud/http-cloud-client.js";

test("only fixed model paths are eligible",()=>{
  assert.equal(eligible("/v1/models",{}),true);
  for(const path of ["/v1/models?x","/api/v1/auth/login","/v1/responses","/health"])assert.equal(eligible(path,{}),false);
  assert.equal(eligible("/v1/responses",{method:"POST",body:"{}"}),true);
  const limit=128*1024*1024;
  assert.equal(eligible("/v1/responses",{method:"POST",body:"x".repeat(limit)}),true);
  assert.equal(eligible("/v1/responses",{method:"POST",body:"x".repeat(limit+1)}),false);
  const bridge=new DirectBridge({device:"d",account:"a",takeKey:()=>"",executable:"unused",gateway:"unused"});
  assert.equal(bridge.select("someone-else","/v1/models",{headers:{"x-device-id":"d"}}),undefined);
});
test("signed generation is submitted once even on ambiguous delivery failure",async()=>{
  let attempts=0,publicCalls=0;
  const direct={
    select(_,path,init){
      assert.equal(path,"/v1/responses");
      assert.equal(init.headers.get("dpop"),"fixture");
      assert.equal(init.headers.get("x-device-id"),"device");
      attempts++;
      return Promise.reject(new Error("pipe closed"));
    }
  };
  const api=new HttpCloudClient({baseUrl:"https://ai.mddxz.top",tokens:{getAccessToken:()=>"token"},
    devices:{get:async()=>({deviceId:"device"})},deviceKeys:{get:async()=>({sign:(_method,url)=>{
      assert.equal(url,"https://ai.mddxz.top/v1/responses");return new Headers({DPoP:"fixture"});
    }})},direct,fetch:async()=>{publicCalls++;throw Error("unexpected fallback")}});
  await assert.rejects(api.createResponse({model:"deepseek/test",input:"test",stream:true},{threadId:"fixture"}),e=>e.code==="SERVER_UNREACHABLE");
  assert.equal(attempts,1);assert.equal(publicCalls,0);
});
test("pipe delivers first event without waiting for end and propagates cancellation",{timeout:5000},async t=>{
  const name="bridge-test-"+randomUUID();
  const pipe=process.platform==="win32"?"\\\\.\\pipe\\"+name:join(tmpdir(),name);
  let closed;
  const done=new Promise(r=>closed=r);
  const server=createServer(async (req,res)=>{
    assert.equal(req.headers["x-bridge-pipe"],"test");
    let body="";for await(const part of req)body+=part;
    assert.equal(body,'{"q":"中文"}');
    res.on("close",closed);
    res.writeHead(200,{"Content-Type":"text/event-stream"});res.write("data: first\n\n");
  });
  t.after(()=>server.close());server.listen(pipe);await once(server,"listening");
  const controller=new AbortController();
  const result=await pipeRequest(pipe,"test","/v1/responses",{method:"POST",body:'{"q":"中文"}',signal:controller.signal});
  const reader=result.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value),"data: first\n\n");
  controller.abort();await done;
});

test("long relay renews only when idle, direct clears relay age",()=>{
  const bridge=new DirectBridge({executable:"unused"});
  const now=Date.now();
  const s={confirmed:true,active:1,relaySince:now-610000,sample:{mode:"relay",checked:now}};
  let renewed=0;
  bridge.retry=(_,immediate)=>{assert.equal(immediate,true);renewed++};
  bridge.updateRoute(s);
  assert.equal(renewed,0);
  s.active=0;
  bridge.updateRoute(s);
  assert.equal(renewed,1);
  s.sample.mode="direct";
  bridge.updateRoute(s);
  assert.equal(s.relaySince,undefined);
});
