// Windows live acceptance. Pass the disposable fixture as JSON on stdin.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DeviceKeyStore } from '../dist-electron/cloud/device-proof.js';
import { DirectBridge } from '../dist-electron/cloud/direct-transport.js';
import { HttpCloudClient } from '../dist-electron/cloud/http-cloud-client.js';
import { CloudTokenSession } from '../dist-electron/cloud/token-store.js';

const { email, password, model } = JSON.parse(readFileSync(0, 'utf8'));
assert.match(email, /^tsnet-[0-9a-f-]{36}@example\.test$/);
const executable = resolve(process.argv[2]);
assert.equal(process.platform, 'win32');
assert.equal(executable.endsWith('bridge-net-acceptance.exe'), true);
const marker = `${executable}.relay`;
const device = { deviceId: randomUUID(), deviceName: 'Temporary tsnet acceptance', platform: 'windows',
  osVersion: process.getSystemVersion?.() ?? process.platform, appVersion: JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version };
const credentials = new Map();
let refreshToken = null;
const tokens = new CloudTokenSession({ readRefreshToken: async () => refreshToken,
  writeRefreshToken: async value => { refreshToken = value; }, deleteRefreshToken: async () => { refreshToken = null; } });
const keys = new DeviceKeyStore({ read: async target => credentials.get(target) ?? null,
  write: async (target, value) => { credentials.set(target, value); }, delete: async target => { credentials.delete(target); } }, 'tsnet-fixture');
const bridge = new DirectBridge({ executable });
const attempts = [];
const account = new HttpCloudClient({ baseUrl: 'https://ai.mddxz.top', tokens, deviceKeys: keys,
  devices: { get: async () => device }, responseTimeoutMs: 90_000,
  direct: {
    activate: bridge.activate.bind(bridge), stop: bridge.stop.bind(bridge), revoke: bridge.revoke.bind(bridge),
    select(user, path, init) {
      const route = bridge.status();
      const selected = bridge.select(user, path, init);
      if (selected) attempts.push({ path, route: route.mode, trace: init.headers.get('x-bridge-trace-id') });
      return selected;
    },
  },
  fetch(url, init) {
    const path = new URL(url).pathname;
    if (path.startsWith('/v1/')) attempts.push({ path, route: 'https', trace: init.headers?.get('x-bridge-trace-id') });
    return fetch(url, init);
  },
});
let enrollments = 0;
bridge.configure(async (...args) => {
  try {
    const result = await account.networkRequest(...args);
    if (args[2] === 'enroll') enrollments++;
    report({ control: args[2], status: 'ok' });
    return result;
  } catch (error) {
    report({ control: args[2], status: /^Network \w+ \d+$/.test(error.message) ? error.message : 'failed' });
    throw error;
  }
});

function report(result) { console.log(JSON.stringify(result)); }

async function route(mode) {
  const end = Date.now() + 150_000;
  let previous;
  while (Date.now() < end) {
    const status = bridge.status();
    const state = `${status.mode}/${status.phase}`;
    if (state !== previous) report({ state, latencyMs: status.latency });
    if (status.mode === mode && status.phase === 'ready') return;
    previous = state;
    await wait(250);
  }
  throw new Error(`Timed out waiting for ${mode}`);
}

async function models(phase, expected) {
  const before = attempts.length;
  const catalog = await account.listModels();
  assert.ok(catalog.data.some(item => item.id === model), 'Fixture model unavailable');
  assert.deepEqual(attempts.slice(before).map(x => x.route), [expected]);
  report({ check: phase, request: '/v1/models', http: 200, route: expected });
}

async function stream(phase, expected, cancel = false) {
  const start = Date.now();
  const controller = new AbortController();
  const trace = randomUUID();
  let firstText, completion, requestId, done = false;
  const before = attempts.length;
  try {
    const { response, contentType } = await account.createResponse({ model, stream: true, store: false,
      input: cancel ? 'Count aloud from 1 through 300, one number per line.' : 'Reply only with the word BRIDGE.',
      max_output_tokens: cancel ? 512 : 64 }, { threadId: randomUUID(), traceId: trace, signal: controller.signal });
    assert.equal(response.status, 200, 'Generation HTTP status');
    assert.match(contentType, /^text\/event-stream/i, 'Generation content type');
    requestId = response.headers.get('x-bridge-ai-request-id');
    assert.ok(requestId, 'Missing server request ID');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      read: for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += chunk.value;
        for (;;) {
          const separator = /\r?\n\r?\n/.exec(pending);
          if (!separator) break;
          const block = pending.slice(0, separator.index);
          pending = pending.slice(separator.index + separator[0].length);
          const lines = block.split(/\r?\n/);
          const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          if (data === '[DONE]') { done = true; continue; }
          const event = JSON.parse(data);
          const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim() ?? event.type;
          if (type === 'response.output_text.delta' && event.delta && firstText === undefined) {
            firstText = Date.now() - start;
            if (cancel) {
              controller.abort();
              await reader.cancel().catch(() => {});
              break read;
            }
          }
          if (type === 'response.completed') completion = Date.now() - start;
          if (type === 'response.failed' || type === 'response.incomplete') {
            throw new Error(`Terminal SSE ${type} ${event.response?.error?.code ?? ''}`);
          }
        }
      }
    } finally { reader.releaseLock(); }
    assert.ok(firstText !== undefined, 'Missing text delta');
    if (!cancel) assert.ok(completion >= firstText, 'Missing completed event');
    if (cancel) await wait(2_000);
    assert.deepEqual(attempts.slice(before), [{ path: '/v1/responses', route: expected, trace }]);
    report({ check: phase, request: '/v1/responses', http: 200, route: expected, trace, requestId,
      firstTextMs: firstText, completionMs: completion, done, cancelled: cancel, submissions: 1 });
  } finally { controller.abort(); }
}

try {
  await rm(marker, { force: true });
  await account.login({ email, password, device });
  report({ check: 'login', http: 200, device: device.deviceId });
  await route('direct');
  await models('direct', 'direct');
  await stream('direct', 'direct');
  await writeFile(marker, 'relay', { flag: 'wx' });
  await route('relay');
  await models('relay', 'relay');
  await stream('relay', 'relay');
  await rm(marker);
  await route('direct');
  await models('recovered', 'direct');
  await stream('recovered', 'direct');
  assert.equal(enrollments, 1, 'Recovery must retain the original binding');
  await wait(61_000);
  await stream('cancel', 'direct', true);
  await account.logout();
  assert.equal(bridge.status().phase, 'idle');
  report({ result: 'PASS', enrollments });
} catch (error) {
  report({ result: 'FAIL', code: error.code, http: error.httpStatus,
    message: !error.code || error.code === 'ERR_ASSERTION' ? error.message : undefined });
  process.exitCode = 1;
} finally {
  await rm(marker, { force: true });
  await bridge.revoke();
}
