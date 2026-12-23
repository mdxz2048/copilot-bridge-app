// Real-link fault-injection scenarios for the tsnet pilot (Windows side). Usage from the app root:
//   node scripts/tsnet-live-scenarios.mjs <stream-cut|revoke|switch-account|gateway-restart|sustained-fallback|edge-403> <bridge-net-acceptance.exe> < fixture.json (stdin)
// fixture.json: {"fixtures":[{"email","password"},...],"model":"..."}. The operator orchestrates the
// counterpart actions when a {"signal":"waiting","name":...} line appears and creates
// $TSNET_SIGNAL_DIR/sig-<name> (default .bridge-dev/sig-<name>) after acting.
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DeviceKeyStore } from '../copilot-bridge-app/dist-electron/cloud/device-proof.js';
import { DirectBridge } from '../copilot-bridge-app/dist-electron/cloud/direct-transport.js';
import { HttpCloudClient } from '../copilot-bridge-app/dist-electron/cloud/http-cloud-client.js';
import { CloudTokenSession } from '../copilot-bridge-app/dist-electron/cloud/token-store.js';

const root = resolve(import.meta.dirname, '..');
const scenario = process.argv[2];
const executable = resolve(process.argv[3]);
const input = JSON.parse(readFileSync(0, 'utf8'));
const { fixtures, model } = input;
const signalDir = process.env.TSNET_SIGNAL_DIR ?? resolve(root, '.bridge-dev');
const sig = name => resolve(signalDir, `sig-${name}`);
const report = value => console.log(JSON.stringify({ at: new Date().toISOString().slice(11, 19), ...value }));

const device = { deviceId: randomUUID(), deviceName: 'Temporary tsnet scenario', platform: 'windows', osVersion: process.getSystemVersion?.() ?? process.platform, appVersion: '0.3.34' };
let refreshToken = null;
const tokens = new CloudTokenSession({ readRefreshToken: async () => refreshToken, writeRefreshToken: async v => { refreshToken = v; }, deleteRefreshToken: async () => { refreshToken = null; } });
const credentials = new Map();
const keys = new DeviceKeyStore({ read: async t => credentials.get(t) ?? null, write: async (t, v) => credentials.set(t, v), delete: async t => credentials.delete(t) }, 'tsnet-scenario');
const bridge = new DirectBridge({ executable });
const attempts = [];
let enrollments = 0;
const account = new HttpCloudClient({ baseUrl: 'https://ai.mddxz.top', tokens, deviceKeys: keys, devices: { get: async () => device }, responseTimeoutMs: 90_000,
  direct: { activate: bridge.activate.bind(bridge), stop: bridge.stop.bind(bridge), revoke: bridge.revoke.bind(bridge),
    select(user, path, init) { const route = bridge.status(); const selected = bridge.select(user, path, init); if (selected) attempts.push({ path, route: route.mode, trace: init.headers.get('x-bridge-trace-id') }); return selected; } },
  fetch(url, init) { const path = new URL(url).pathname; if (path.startsWith('/v1/')) attempts.push({ path, route: 'https', trace: init.headers?.get('x-bridge-trace-id') }); return fetch(url, init); },
});
bridge.configure(async (...args) => {
  try { const result = await account.networkRequest(...args); if (args[2] === 'enroll') enrollments++; report({ control: args[2], status: 'ok' }); return result; }
  catch (e) { report({ control: args[2], status: 'failed', message: String(e?.message ?? e).slice(0, 120), code: e?.code, http: e?.httpStatus }); throw e; }
});
const light = () => ({ mode: bridge.status().mode, phase: bridge.status().phase, latency: bridge.status().latency });

async function waitRoute(mode, timeoutMs = 150_000) {
  const end = Date.now() + timeoutMs; let previous;
  while (Date.now() < end) {
    const s = bridge.status(); const state = `${s.mode}/${s.phase}`;
    if (state !== previous) { report({ state, latencyMs: s.latency, enrollments }); previous = state; }
    if (s.mode === mode && s.phase === 'ready') return s;
    await wait(250);
  }
  throw new Error(`Timed out waiting for ${mode}`);
}
async function waitUntil(predicate, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const v = predicate(); if (v) return v; await wait(250); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function signal(name, timeoutMs = 180_000) {
  const file = sig(name);
  await rm(file, { force: true });
  report({ signal: 'waiting', name });
  await waitUntil(() => existsSync(file), timeoutMs, 'signal ' + name);
  await rm(file, { force: true });
  report({ signal: 'received', name });
}
async function listModels(phase, expected) {
  const before = attempts.length;
  const catalog = await account.listModels();
  const routes = attempts.slice(before).map(x => x.route);
  report({ check: phase, request: '/v1/models', http: 200, routes, expected, count: catalog.data.length });
  return routes;
}
async function stream(phase, expected, cancel = false) {
  const start = Date.now(); const controller = new AbortController(); const trace = randomUUID();
  let firstText, completion, requestId, done = false; const before = attempts.length;
  try {
    const { response } = await account.createResponse({ model, stream: true, store: false,
      input: cancel ? 'Count aloud from 1 through 300, one number per line.' : 'Reply only with the word BRIDGE.', max_output_tokens: cancel ? 512 : 64 },
      { threadId: randomUUID(), traceId: trace, signal: controller.signal });
    requestId = response.headers.get('x-bridge-ai-request-id');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      read: for (;;) {
        const chunk = await reader.read(); if (chunk.done) break; pending += chunk.value;
        for (;;) {
          const sep = /\r?\n\r?\n/.exec(pending); if (!sep) break;
          const block = pending.slice(0, sep.index); pending = pending.slice(sep.index + sep[0].length);
          const lines = block.split(/\r?\n/); const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
          if (!data) continue; if (data === '[DONE]') { done = true; continue; }
          const event = JSON.parse(data); const type = lines.find(l => l.startsWith('event:'))?.slice(6).trim() ?? event.type;
          if (type === 'response.output_text.delta' && event.delta && firstText === undefined) { firstText = Date.now() - start; if (cancel) { controller.abort(); await reader.cancel().catch(() => {}); break read; } }
          if (type === 'response.completed') completion = Date.now() - start;
        }
      }
    } finally { reader.releaseLock(); }
    if (cancel) await wait(2_000);
    report({ check: phase, request: '/v1/responses', http: 200, trace, requestId, firstTextMs: firstText, completionMs: completion, done, cancelled: cancel, routes: attempts.slice(before).map(x => x.route), expected });
  } finally { controller.abort(); }
}

async function run() {
  const [A, B] = fixtures;
  if (scenario === 'stream-cut') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('before-cut', 'direct');
    const trace = randomUUID(), start = Date.now(); let requestId = null, firstDeltaMs = null, cutError = null, events = 0;
    const controller = new AbortController();
    try {
      const { response } = await account.createResponse({ model, stream: true, store: false,
        input: 'Count aloud from 1 through 300, one number per line.', max_output_tokens: 512 }, { threadId: randomUUID(), traceId: trace, signal: controller.signal });
      requestId = response.headers.get('x-bridge-ai-request-id');
      report({ cut: 'stream-started', requestId, trace });
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader(); let pending = '';
      try {
        read: for (;;) {
          const chunk = await reader.read(); if (chunk.done) break; pending += chunk.value;
          for (;;) {
            const sep = /\r?\n\r?\n/.exec(pending); if (!sep) break;
            const block = pending.slice(0, sep.index); pending = pending.slice(sep.index + sep[0].length);
            const lines = block.split(/\r?\n/); const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
            if (!data || data === '[DONE]') continue;
            const event = JSON.parse(data); events++;
            if (event.type === 'response.output_text.delta' && firstDeltaMs === null) {
              firstDeltaMs = Date.now() - start;
              const child = bridge.current?.child;
              report({ cut: 'killing-helper', firstDeltaMs, childPid: child?.pid, events });
              child?.kill();
              break read;
            }
          }
        }
      } catch (e) { cutError = { code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 120) }; }
      finally { reader.releaseLock(); }
    } catch (e) { cutError = { code: e?.code ?? null, name: e?.name, message: String(e?.message ?? e).slice(0, 120) }; }
    controller.abort();
    report({ cut: 'result', trace, requestId, firstDeltaMs, events, cutError, submissions: attempts.filter(a => a.trace === trace).length, routes: attempts.filter(a => a.trace === trace).map(a => a.route), status: light() });
    try { const routes = await listModels('after-cut', 'https'); report({ afterCutRoutes: routes }); } catch (e) { report({ afterCutListError: String(e?.message ?? e).slice(0, 120), code: e?.code }); }
    try { await waitUntil(() => enrollments >= 2, 90_000, 're-enroll'); report({ reenrolled: true, enrollments }); } catch (e) { report({ reenrollError: e.message }); }
    try { await waitRoute('direct', 120_000); await listModels('after-recover', 'direct'); } catch (e) { report({ recoverError: e.message, status: light() }); }
    report({ done: 'stream-cut', enrollments });
    return;
  }

  if (scenario === 'revoke') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('before-revoke', 'direct');
    const bindingId = bridge.current?.bindingId;
    report({ waiting: 'revoke', bindingId, enrollments });
    await signal('revoke');
    const before = attempts.length; let firstError = null;
    try { await account.listModels(); report({ check: 'after-revoke-first', result: 'unexpected-200' }); }
    catch (e) { firstError = { code: e?.code ?? null, http: e?.httpStatus ?? null, message: String(e?.message ?? e).slice(0, 120) }; }
    report({ check: 'after-revoke-first', error: firstError, routes: attempts.slice(before), status: light() });
    await wait(3_000);
    const before2 = attempts.length; let secondError = null;
    try { await account.listModels(); report({ check: 'after-revoke-next', result: 'unexpected-200' }); }
    catch (e) { secondError = { code: e?.code ?? null, http: e?.httpStatus ?? null, message: String(e?.message ?? e).slice(0, 120) }; }
    report({ check: 'after-revoke-next', error: secondError, routes: attempts.slice(before2), status: light() });
    for (let i = 0; i < 6; i++) { await wait(5_000); report({ poll: i, status: light(), enrollments }); }
    report({ done: 'revoke', enrollments });
    return;
  }

  if (scenario === 'switch-account') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login-A', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('A-models', 'direct');
    const bindingA = bridge.current?.bindingId;
    report({ account: 'A', bindingId: bindingA, enrollments });
    await account.login({ email: B.email, password: B.password, device });
    report({ check: 'login-B', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('B-models', 'direct');
    const bindingB = bridge.current?.bindingId;
    report({ account: 'B', bindingId: bindingB, enrollments, sameBinding: bindingA === bindingB });
    report({ done: 'switch-account', bindingA, bindingB, enrollments });
    return;
  }

  if (scenario === 'gateway-restart') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('before-stop', 'direct');
    await signal('stop-gateway');
    await waitUntil(() => bridge.status().mode === 'https', 60_000, 'https fallback');
    report({ fallback: light() });
    await listModels('during-outage', 'https');
    await signal('start-gateway');
    await waitRoute('direct', 180_000);
    await listModels('after-restart', 'direct');
    report({ done: 'gateway-restart', enrollments });
    return;
  }

  if (scenario === 'sustained-fallback') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('before-stop', 'direct');
    const bindingBefore = bridge.current?.bindingId;
    const started = Date.now();
    await signal('stop-gateway');
    await waitUntil(() => bridge.status().mode === 'https', 60_000, 'https fallback');
    report({ fallback: light(), bindingBefore });
    const ro = setInterval(() => report({ observe: 'still-fallback', status: light(), enrollments, sec: Math.round((Date.now() - started) / 1000) }), 30_000);
    try { await waitUntil(() => enrollments >= 2, 300_000, 'sustained fallback re-enroll'); }
    finally { clearInterval(ro); }
    report({ reenrolled: true, enrollments, sec: Math.round((Date.now() - started) / 1000), status: light(), bindingAfter: bridge.current?.bindingId });
    await signal('start-gateway');
    await waitRoute('direct', 180_000);
    await listModels('after-restore', 'direct');
    report({ done: 'sustained-fallback', enrollments });
    return;
  }

  if (scenario === 'edge-403') {
    await account.login({ email: A.email, password: A.password, device });
    report({ check: 'login', user: account.getCachedUserId(), device: device.deviceId });
    await waitRoute('direct');
    await listModels('before', 'direct');
    report({ waiting: 'revoke', bindingId: bridge.current?.bindingId });
    await signal('revoke');
    const before = attempts.length; let error = null;
    try { await account.listModels(); } catch (e) { error = { code: e?.code ?? null, http: e?.httpStatus ?? null, message: String(e?.message ?? e).slice(0, 140) }; }
    report({ check: 'edge-403', error, routes: attempts.slice(before), status: light() });
    await wait(5_000);
    report({ after: light(), enrollments });
    return;
  }

  throw new Error('unknown scenario ' + scenario);
}

try {
  await run();
} catch (error) {
  report({ result: 'FAIL', message: String(error?.message ?? error).slice(0, 200), code: error?.code, http: error?.httpStatus, status: light() });
  process.exitCode = 1;
} finally {
  try { await bridge.revoke(); } catch {}
  bridge.stop();
}
process.exit(process.exitCode ?? 0);
