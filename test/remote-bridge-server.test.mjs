import assert from "node:assert/strict";
import test from "node:test";
import { MockCloudClient } from "../dist-electron/cloud/mock-cloud-client.js";
import { RemoteBridgeServer } from "../dist-electron/cloud/remote-bridge-server.js";

const responsePayload = {
  id: "resp_0123456789abcdef0123456789abcdef",
  object: "response",
  status: "completed",
  model: "mock/mock-chat",
  output: [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "done" }],
  }],
  usage: {
    input_tokens: 1,
    output_tokens: 1,
    total_tokens: 2,
    request_id: "11111111-1111-4111-8111-111111111111",
  },
};

test("pending GPT selection never generates and later catalog activation permits a new request",async()=>{
  let available=false,calls=0;
  const client={getMe:async()=>({id:'fixture-user'}),listModels:async()=>({data:[{id:'openai/gpt-fixture',availability:available?'READY':'SETUP_REQUIRED',statusMessage:'待管理员充值与启用',capabilities:{tools:true,vision:false,streaming:true,reasoning:false,nativeResponses:true,responsesProfile:'openai',reasoningModes:['normal'],defaultReasoningMode:'normal'}}]}),createResponse:async()=>{calls++;return {contentType:'application/json',response:Response.json({...responsePayload,model:'openai/gpt-fixture'})};}};
  const bridge=new RemoteBridgeServer(client,0,undefined,undefined,undefined,{getApiKey:async()=>'synthetic-local',getModel:async()=>'openai/gpt-fixture'});
  try{
    const status=await bridge.start();
    assert.equal((await bridge.models())[0].availability,'SETUP_REQUIRED');
    const send=()=>fetch(status.endpoint+'/v1/responses',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer synthetic-local'},body:JSON.stringify({model:'client-alias',input:'fixture',stream:false})});
    const pending=await send();assert.equal(pending.status,503);assert.equal((await pending.json()).error.code,'MODEL_UNAVAILABLE');assert.equal(calls,0);
    available=true;const ready=await send();assert.equal(ready.status,200);await ready.json();assert.equal(calls,1);
  }finally{await bridge.stop();}
});

test("the ChatGPT picker selects an authorized model and unauthorized names are rejected",async()=>{
  let forwarded,generations=0;
  const model=(id)=>({id,availability:"READY",capabilities:{tools:true,vision:false,streaming:true,reasoning:true,nativeResponses:true,responsesProfile:"openai",reasoningModes:["normal","thinking","auto"],defaultReasoningMode:"auto"}});
  const client={getMe:async()=>({id:'fixture-user'}),listModels:async()=>({data:[model('bailian/qwen4-max'),model('bailian/kimi-k3.1-pro')]}),createResponse:async(request)=>{forwarded=request;generations++;return {contentType:'application/json',response:Response.json({...responsePayload,model:request.model})};}};
  const bridge=new RemoteBridgeServer(client,0,undefined,undefined,undefined,{getApiKey:async()=>'synthetic-local',getModel:async()=>'bailian/qwen4-max',getReasoning:async()=>null});
  try{
    const status=await bridge.start();
    const send=(model)=>fetch(status.endpoint+'/v1/responses',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer synthetic-local'},body:JSON.stringify({model,input:'fixture',stream:false})});
    const selected=await send('bailian/kimi-k3.1-pro');assert.equal(selected.status,200);await selected.json();
    assert.equal(forwarded.model,'bailian/kimi-k3.1-pro');
    const denied=await send('bailian/not-authorized');assert.equal(denied.status,403);assert.equal((await denied.json()).error.code,'MODEL_NOT_ALLOWED');
    assert.equal(generations,1);
  }finally{await bridge.stop();}
});

test("strips implicit Codex reasoning effort for non-reasoning models while keeping explicit mode and reasoning models intact",async()=>{
  const forwarded=[];
  const client={getMe:async()=>({id:'fixture-user'}),listModels:async()=>({data:[
    {id:'openai/gpt-6.1-sol',availability:'READY',capabilities:{tools:true,vision:true,streaming:true,reasoning:false,nativeResponses:true,responsesProfile:'openai',reasoningModes:['normal'],defaultReasoningMode:'normal'}},
    {id:'openai/gpt-6.3-astra',availability:'READY',capabilities:{tools:true,vision:true,streaming:true,reasoning:true,nativeResponses:true,responsesProfile:'openai',reasoningModes:['normal','thinking','auto'],defaultReasoningMode:'auto'}},
  ]}),createResponse:async(request)=>{forwarded.push(structuredClone(request));return {contentType:'application/json',response:Response.json({...responsePayload,model:request.model})};}};
  const bridge=new RemoteBridgeServer(client,0,undefined,undefined,undefined,{getApiKey:async()=>'synthetic-local',getModel:async()=>'openai/gpt-6.1-sol',getReasoning:async()=>null});
  try{
    const status=await bridge.start();
    const post=(body)=>fetch(status.endpoint+'/v1/responses',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer synthetic-local'},body:JSON.stringify({...body,input:'hi',stream:false})});
    assert.equal((await post({model:'openai/gpt-6.1-sol',reasoning:{effort:'high'}})).status,200);
    assert.equal(forwarded.at(-1).reasoning,undefined);
    assert.equal((await post({model:'openai/gpt-6.1-sol',reasoning:{effort:'medium',summary:'auto'}})).status,200);
    assert.deepEqual(forwarded.at(-1).reasoning,{summary:'auto'});
    assert.equal((await post({model:'openai/gpt-6.1-sol',reasoning:{mode:'thinking',effort:'high'}})).status,200);
    assert.deepEqual(forwarded.at(-1).reasoning,{mode:'thinking',effort:'high'});
    assert.equal((await post({model:'openai/gpt-6.3-astra',reasoning:{effort:'high'}})).status,200);
    assert.deepEqual(forwarded.at(-1).reasoning,{effort:'high'});
  }finally{await bridge.stop();}
});

test("notifies settlement after a JSON response completes", async () => {
  const notifications = [];
  const client = new MockCloudClient()
    .respond("getMe", {
      id: "22222222-2222-4222-8222-222222222222",
      email: "desktop@example.test",
      role: "USER",
      status: "ACTIVE",
    })
    .respond("createResponse", {
      contentType: "application/json",
      response: Response.json(responsePayload),
    });
  const bridge = new RemoteBridgeServer(
    client,
    0,
    undefined,
    undefined,
    (target) => notifications.push(target),
  );
  try {
    const status = await bridge.start();
    const response = await fetch(`${status.endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/mock-chat",
        input: "hello",
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
    await response.json();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(notifications, [{
      responseId: responsePayload.id,
      requestId: responsePayload.usage.request_id,
      recovery: false,
    }]);
  } finally {
    await bridge.stop();
  }
});

test("requests settlement recovery when SSE ends without completion", async () => {
  const notifications = [];
  const stream = [
    "event: response.created",
    `data: ${JSON.stringify({
      type: "response.created",
      response: { id: responsePayload.id },
    })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const client = new MockCloudClient()
    .respond("getMe", {
      id: "22222222-2222-4222-8222-222222222222",
      email: "desktop@example.test",
      role: "USER",
      status: "ACTIVE",
    })
    .respond("createResponse", {
      contentType: "text/event-stream",
      response: new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "X-Bridge-AI-Request-Id": responsePayload.usage.request_id,
        },
      }),
    });
  const bridge = new RemoteBridgeServer(
    client,
    0,
    undefined,
    undefined,
    (target) => notifications.push(target),
  );
  try {
    const status = await bridge.start();
    const response = await fetch(`${status.endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/mock-chat",
        input: "hello",
        stream: true,
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(notifications, [{
      responseId: responsePayload.id,
      requestId: responsePayload.usage.request_id,
      recovery: true,
    }]);
  } finally {
    await bridge.stop();
  }
});

test("SSE done and completed capture a call once without stealing another conversation's call ID", async () => {
  const call = {
    type: "function_call",
    call_id: "call_1",
    name: "read_file",
    arguments: "{}",
  };
  const otherCall = { ...call, call_id: "call_2", name: "edit_file" };
  const toolResponse = { ...responsePayload, output: [call, otherCall] };
  const stream = [
    "event: response.output_item.done",
    `data: ${JSON.stringify({ type: "response.output_item.done", item: call })}`,
    "",
    "event: response.output_item.done",
    `data: ${JSON.stringify({ type: "response.output_item.done", item: otherCall })}`,
    "",
    "event: response.completed",
    `data: ${JSON.stringify({ type: "response.completed", response: toolResponse })}`,
    "",
  ].join("\n");
  const requests = [];
  const notifications = [];
  const client = new MockCloudClient().respond("getMe", {
    id: "22222222-2222-4222-8222-222222222222",
    email: "desktop@example.test",
    role: "USER",
    status: "ACTIVE",
  });
  client.createResponse = async (request, options) => {
    requests.push({ request: structuredClone(request), options });
    if (requests.length === 1) {
      return {
        contentType: "text/event-stream",
        response: new Response(stream, { headers: { "content-type": "text/event-stream" } }),
      };
    }
    return {
      contentType: "application/json",
      response: Response.json(requests.length === 2 ? toolResponse : responsePayload),
    };
  };
  const bridge = new RemoteBridgeServer(client, 0, undefined, undefined,
    (target) => notifications.push(target));
  try {
    const status = await bridge.start();
    assert.equal(status.state, "ready");
    const post = (input, streamResponse = false) => fetch(`${status.endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/mock-chat",
        input,
        stream: streamResponse,
        ...(streamResponse && { tools: [{ type: "function", name: "read_file" }, {type:"function",name:"edit_file"}] }),
      }),
    });
    const first = await post("original prompt", true);
    assert.equal(first.status, 200);
    await first.text();
    const collision = await post("independent prompt");
    assert.equal(collision.status, 502);
    assert.equal((await collision.json()).error.code, "INVALID_SERVER_RESPONSE");
    assert.notEqual(requests[0].options.threadId, requests[1].options.threadId);

    const continuation = await post([
      { type: "function_call_output", call_id: call.call_id, output: "marker" },
    ]);
    assert.equal(continuation.status, 409);
    const acknowledgment = await continuation.json();
    assert.equal(acknowledgment.error.code, "TOOL_RESULTS_PENDING");
    assert.equal(requests.length, 2, "partial tool outputs must not reach Cloud");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notifications.length, 1, "local acknowledgment must not report settlement");

    const previousOutput = {
      type: "function_call_output", call_id: call.call_id, output: "marker",
    };
    const nextOutput = {
      type: "function_call_output", call_id: otherCall.call_id, output: "second marker",
    };
    for (const invalid of [
      [{ ...previousOutput, output: "tampered" }, nextOutput],
      [previousOutput, previousOutput, nextOutput],
      [{ ...previousOutput, call_id: "another-thread" }, nextOutput],
    ]) {
      const rejected = await post(invalid);
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error.code, "VALIDATION_ERROR");
      assert.equal(requests.length, 2, "invalid history must not reach Cloud");
    }
    const otherContinuation = await post([
      previousOutput, nextOutput,
    ]);
    assert.equal(otherContinuation.status, 200);
    await otherContinuation.json();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].options.threadId, requests[0].options.threadId);
    assert.deepEqual(requests[2].request.input, [
      { role: "user", content: "original prompt" },
      call,
      otherCall,
      previousOutput,
      nextOutput,
    ]);
  } finally {
    await bridge.stop();
  }
});

test("streaming partial tool output explicitly waits without Cloud usage or settlement", async () => {
  const calls = ["call_a", "call_b"].map((call_id) => ({
    type: "function_call", call_id, name: "read_file", arguments: "{}",
  }));
  const initialResponse = { ...responsePayload, output: calls };
  const requested = [];
  const settlements = [];
  const client = new MockCloudClient().respond("getMe", {
    id: "22222222-2222-4222-8222-222222222222",
    email: "desktop@example.test", role: "USER", status: "ACTIVE",
  });
  client.createResponse = async (request) => {
    requested.push(structuredClone(request));
    if (requested.length === 1) {
      return { contentType: "application/json", response: Response.json(initialResponse) };
    }
    return {
      contentType: "text/event-stream",
      response: new Response(
        `event: response.completed\ndata: ${JSON.stringify({ response: responsePayload })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
    };
  };
  const bridge = new RemoteBridgeServer(client, 0, undefined, undefined,
    (target) => settlements.push(target));
  try {
    const status = await bridge.start();
    const post = (input, stream) => fetch(`${status.endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/mock-chat", input, stream }),
    });
    const initial = await post("hello", false);
    assert.equal(initial.status, 200);
    assert.equal((await initial.json()).output.length, 2);
    const partial = await post([
      { type: "function_call_output", call_id: "call_a", output: "first" },
    ], true);
    assert.equal(partial.status, 409);
    assert.equal((await partial.json()).error.code, "TOOL_RESULTS_PENDING");
    assert.equal(requested.length, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settlements.length, 1);

    const final = await post([
      { type: "function_call_output", call_id: "call_b", output: "second" },
    ], true);
    assert.equal(final.status, 200);
    assert.match(await final.text(), /response.completed/);
    assert.equal(requested.length, 2);
    assert.deepEqual(requested[1].input, [
      { role: "user", content: "hello" },
      ...calls,
      { type: "function_call_output", call_id: "call_a", output: "first" },
      { type: "function_call_output", call_id: "call_b", output: "second" },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settlements.length, 2);
  } finally {
    await bridge.stop();
  }
});

test("cumulative history from another active conversation cannot satisfy a pending call", async () => {
  const calls = (prefix) => ["1", "2"].map((suffix) => ({
    type: "function_call", call_id: `${prefix}${suffix}`,
    name: "read_file", arguments: "{}",
  }));
  const received = [];
  const client = new MockCloudClient().respond("getMe", {
    id: "22222222-2222-4222-8222-222222222222",
    email: "desktop@example.test", role: "USER", status: "ACTIVE",
  });
  client.createResponse = async (request, options) => {
    received.push({ request: structuredClone(request), threadId: options.threadId });
    return {
      contentType: "application/json",
      response: Response.json({
        ...responsePayload,
        output: received.length === 1 ? calls("a")
          : received.length === 2 ? calls("b") : responsePayload.output,
      }),
    };
  };
  const bridge = new RemoteBridgeServer(client, 0);
  try {
    const { endpoint } = await bridge.start();
    const post = (input) => fetch(`${endpoint}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/mock-chat", input }),
    });
    for (const prompt of ["first", "second"]) {
      const response = await post(prompt);
      assert.equal(response.status, 200);
      await response.json();
    }
    assert.notEqual(received[0].threadId, received[1].threadId);
    const a1 = { type: "function_call_output", call_id: "a1", output: "first" };
    const a2 = { type: "function_call_output", call_id: "a2", output: "second" };
    const b1 = { type: "function_call_output", call_id: "b1", output: "other" };
    for (const partial of [a1, b1]) {
      const response = await post([partial]);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "TOOL_RESULTS_PENDING");
    }
    assert.equal(received.length, 2);
    const mixed = await post([b1, a2]);
    assert.equal(mixed.status, 400);
    assert.equal((await mixed.json()).error.code, "VALIDATION_ERROR");
    assert.equal(received.length, 2);

    const final = await post([a1, a2]);
    assert.equal(final.status, 200);
    await final.json();
    assert.equal(received[2].threadId, received[0].threadId);
    assert.deepEqual(received[2].request.input.slice(-2), [a1, a2]);
    const otherFinal = await post([b1, {
      type: "function_call_output", call_id: "b2", output: "other second",
    }]);
    assert.equal(otherFinal.status, 200);
    await otherFinal.json();
    assert.equal(received[3].threadId, received[1].threadId);
  } finally {
    await bridge.stop();
  }
});


test("concurrent starts share one authentication and stop cancels an unfinished start",async()=>{
 let calls=0,release;
 const client={getMe:async()=>{calls++;await new Promise(resolve=>{release=resolve;});return{id:"fixture"};}};
 const bridge=new RemoteBridgeServer(client,0);
 try {
  const a=bridge.start(),b=bridge.start();assert.equal(calls,1);
  await bridge.stop();release();await Promise.all([a,b]);assert.equal(bridge.getStatus().state,"stopped");
  const c=bridge.start();release();assert.equal((await c).state,"ready");assert.equal(calls,2);
 }finally{await bridge.stop();}
});

test("only authenticated model or response traffic acknowledges configuration, callback failures do not block requests",async()=>{
 let observed=0;
 const client={getMe:async()=>({id:"fixture"}),listModels:async()=>({data:[]})};
 const bridge=new RemoteBridgeServer(client,0,undefined,undefined,undefined,{getApiKey:async()=>"fixture-key",onConnectionObserved:()=>{observed++;throw Error("fixture callback error");}});
 try {
  const status=await bridge.start(),headers={authorization:"Bearer fixture-key"};
  assert.equal((await fetch(status.endpoint+"/health")).status,200);
  assert.equal((await fetch(status.endpoint+"/v1/models")).status,401);
  await fetch(status.endpoint+"/unknown",{headers});assert.equal(observed,0);
  assert.equal((await fetch(status.endpoint+"/v1/models",{headers})).status,200);
  assert.equal(observed,1);
 }finally{await bridge.stop();}
});
