import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpCloudClient} from '../dist-electron/cloud/http-cloud-client.js';
const id='11111111-1111-4111-8111-111111111111',date=new Date().toISOString();
function client(fetch,options={}){return new HttpCloudClient({baseUrl:'https://cloud.example.test',tokens:{getAccessToken:()=> 'fixture-token'},devices:{get:async()=>({deviceId:id})},deviceKeys:{get:async()=>({sign:()=>new Headers({'DPoP':'fixture-proof'})})},fetch,...options});}
const operations=[api=>api.createPurchaseTicket(),api=>api.listPurchaseClaims(1,'PENDING'),api=>api.getPurchaseTicketStatus(id),api=>api.getRewardNotices(),api=>api.acknowledgeReward(id)];
test('purchase notices use authenticated account scope and acknowledge the exact submission attempt',async()=>{const requests=[];const api=client(async(url,init)=>{requests.push({url,init});return Response.json(url.endsWith('/ack')?{ok:true}:{data:[]});});await api.getPurchaseNotices();await api.acknowledgePurchaseNotice(id,2);assert.ok(requests[0].url.endsWith('/me/purchase-notices'));assert.equal(requests[0].init.headers.get('dpop'),'fixture-proof');assert.deepEqual(JSON.parse(requests[1].init.body),{attempt:2});});
test('purchase and reward APIs use signed device authentication and encode only their scoped payloads',async()=>{const requests=[];const api=client(async(url,init)=>{requests.push({url,init});const path=new URL(url).pathname;if(path.endsWith('/ack'))return Response.json({ok:true});if(path.endsWith('/reward-notices'))return Response.json({data:[]});if(path.endsWith('/purchase-claims'))return Response.json({data:[],total:0,page:1,pageSize:20});if(path.endsWith('/'+id))return Response.json({state:'WAITING',claim:null});return Response.json({id,url:'https://cloud.example.test/order-submit#ticket=fixture',expiresAt:date,maskedAccount:'p***@example.test'});});for(const operation of operations)await operation(api);assert.equal(requests.length,5);for(const {init}of requests){assert.equal(init.headers.get('authorization'),'Bearer fixture-token');assert.equal(init.headers.get('x-device-id'),id);assert.equal(init.headers.get('dpop'),'fixture-proof');}assert.equal(requests[0].init.body,'{}');assert.equal(requests[4].init.body,'{}');assert.ok(requests[1].url.includes('status=PENDING'));});
test('every purchase and reward API releases stalled requests and never automatically replays a write',async()=>{for(const operation of operations){let calls=0;const api=client(async()=>{calls++;return new Promise(()=>{});},{timeoutMs:15});await assert.rejects(operation(api),e=>e.code==='SERVER_UNREACHABLE'&&e.message.includes('网络可能不稳定'));assert.equal(calls,1);}});
test('logged out purchase requests do not reach the server; scoped errors preserve Chinese feedback',async()=>{let calls=0;const api=client(async()=>{calls++;return Response.json({});},{tokens:{getAccessToken:()=>null,readRefreshToken:async()=>null,clear:async()=>{}}});await assert.rejects(api.createPurchaseTicket(),e=>e.code==='UNAUTHORIZED');assert.equal(calls,0);const rejected=client(async()=>Response.json({error:{code:'PURCHASE_LINK_EXPIRED',message:'二维码已过期，请重新生成。',requestId:id}},{status:410}));await assert.rejects(rejected.getPurchaseTicketStatus(id),e=>e.code==='PURCHASE_LINK_EXPIRED'&&e.message.includes('重新生成'));});


test('recharge options are fetched fresh without device credentials and reject non-Xianyu links', async () => {
  const products = [10, 20, 50].map(amount => ({ amount, itemUrl: `https://p.goofish.com/item/Test${amount}` }));
  const requests = [];
  const api = client(async (url, init) => {
    requests.push({ url, init });
    return Response.json({ products });
  });
  assert.deepEqual(await api.getPurchaseOptions(), { products });
  assert.equal(new URL(requests[0].url).pathname, '/api/v1/purchase-options');
  assert.equal(requests[0].init.cache, 'no-store');
  assert.equal(requests[0].init.headers.has('authorization'), false);
  assert.equal(requests[0].init.headers.has('dpop'), false);
  const rejected = client(async () => Response.json({
    products: [{ ...products[0], itemUrl: 'https://p.goofish.com.example.test/item/no' }, ...products.slice(1)],
  }));
  await assert.rejects(rejected.getPurchaseOptions(), error => error.code === 'INVALID_SERVER_RESPONSE');
});
