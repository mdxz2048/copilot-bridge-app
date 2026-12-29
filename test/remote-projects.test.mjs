import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {WebSocketServer} from 'ws';
import { RemoteConnection } from '../dist-electron/remote-connection.js';
import { RemoteCodex } from '../dist-electron/remote-codex.js';

test('remote grants apply only to projects returned by the currently connected Codex', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bridge-projects-')));
  const account = randomUUID();
  const existing = join(directory, 'existing');
  const newRoot = join(directory, 'new-root');
  const manual = join(directory, 'manual');
  const file = join(directory, 'remote.json');
  await Promise.all([existing, newRoot, manual].map(path => mkdir(path)));
  const saved = [existing, manual].map(path => ({id: randomUUID(), name: 'Old label',
    profile: directory, path, enabled: true}));
  await writeFile(file, JSON.stringify({[account]: {web: true, projects: saved}}));
  const polls = [];
  const bridge = new RemoteConnection({file, shim: 'fixture-shim', cloud: {getCachedUserId: () => account,
    remoteWorkspace: async (_path, _schema, body) => {polls.push(body); return {commands: []};}},
    siteOrigin: null, launchChatGpt: async () => {}});
  let connected = false;
  let chatGptStarted = false;
  let projects = [];
  bridge.environment = {read: async () => 'fixture-shim'};
  bridge.codex = {disconnect() {}, get profile() {return connected ? directory : null;},
    get ready() {return connected;}, connectionVersion: 0, listProjects: async () => projects,
    async connect() {if (!chatGptStarted) throw Error('Not started'); connected = true;}};
  const sync = async () => {
    bridge.catalogUntil = 0;
    await bridge.poll();
    await bridge.refreshProjects;
    return bridge.status();
  };
  try {
    assert.deepEqual((await bridge.status()).projects, []);
    await bridge.poll();
    assert.equal(polls.at(-1).ready, false);
    chatGptStarted = true;
    projects = [{id: 'current', name: 'Current project', paths: [existing]}];
    assert.deepEqual((await sync()).projects, [{id: saved[0].id, name: 'Current project', path: existing, enabled: true}]);
    await bridge.poll();
    assert.equal((await bridge.status()).webReady, true);
    assert.deepEqual(polls.at(-1).projects, [{id: saved[0].id, name: 'Current project'}]);
    assert.deepEqual(bridge.available().map(project => project.codexId), ['current']);
    await bridge.setProjectEnabled(saved[0].id, false);
    assert.equal((await bridge.status()).webReady, false);
    await bridge.setProjectEnabled(saved[0].id, true);
    projects[0].paths = [existing, newRoot];
    assert.equal((await sync()).projects[0].enabled, false);
    await bridge.setProjectEnabled(saved[0].id, true);
    assert.deepEqual(bridge.available()[0].roots, [existing, newRoot]);
    projects = [];
    assert.deepEqual((await sync()).projects, []);
    assert.deepEqual(bridge.available(), []);
  } finally {
    bridge.close();
    await rm(directory, {recursive: true, force: true});
  }
});

test('an unassigned legacy thread is visible only under a unique project root', () => {
  const codex = new RemoteCodex('');
  const root = 'project-root';
  const project = {codexId: 'current', path: root, roots: [root], unassignedRoots: []};
  assert.equal(codex.ownsThread(project, {projectId: 'current'}, root), true);
  assert.equal(codex.ownsThread(project, {projectId: 'current'}, 'outside'), false);
  assert.equal(codex.ownsThread(project, {projectId: 'another'}, root), false);
  assert.equal(codex.ownsThread(project, {}, root), false);
  assert.equal(codex.ownsThread({...project, unassignedRoots: [root]}, {}, root), true);
});

test('offline preview follows desktop order and cannot grant or publish access', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-preview-')));
  const account = randomUUID();
  const bridge = new RemoteConnection({file: join(home, 'permissions.json'), codexHome: home,
    shim: 'fixture', cloud: {getCachedUserId: () => account},
    siteOrigin: null, launchChatGpt: async () => {}});
  try {
    const rootPaths = [home];
    await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({
      'project-order': ['b', 'a'], 'local-projects': {a: {name: 'A', rootPaths}, b: {name: 'B', rootPaths}},
    }));
    await bridge.status();
    await bridge.refreshProjects;
    const state = await bridge.status();
    assert.equal(state.preview, true);
    assert.deepEqual(state.projects.map(item => item.name), ['B', 'A']);
    assert.deepEqual(bridge.available(), []);
    await assert.rejects(bridge.setProjectEnabled(state.projects[0].id, true), /ChatGPT/);
  } finally {
    bridge.close();
    await rm(home, {recursive: true, force: true});
  }
});

test('thread list asks for all providers and still checks the project', async () => {
  const path = await realpath(tmpdir());
  const codex = new RemoteCodex('');
  codex.runtime = {profile: path};
  codex.rpc = async (method, params) => {
    assert.equal(method, 'thread/list');
    assert.deepEqual(params.modelProviders, []);
    return {data: ['openai', 'copilot_bridge_desktop', 'excluded'].map(name => ({
      id: randomUUID(), cwd: path, name, projectId: name === 'excluded' ? 'different' : 'same',
    }))};
  };
  const rows = await codex.perform({path, profile: path, codexId: 'same'}, {kind: 'threads'}, () => true);
  assert.deepEqual(rows.map(row => row.title), ['openai', 'copilot_bridge_desktop']);
});

test('legacy sidebar membership excludes projectless and differently assigned threads', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-mapping-')));
  try {
    await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({
      'project-order': ['oldB', 'oldA'],
      'app-server-project-id-by-legacy-project-id-by-host': {['local:' + home]: {oldA: 'a', oldB: 'b'}},
      'thread-project-assignments': {one: {projectKind: 'local', projectId: 'oldA'}},
      'projectless-thread-ids': ['two'],
    }));
    const {order, assignments} = await RemoteConnection.prototype.desktopProjects(home);
    assert.equal(order.get('b'), 0);
    assert.equal(order.get('a'), 1);
    const codex = new RemoteCodex('');
    const project = {path: home, codexId: 'a', assignments, unassignedRoots: [home]};
    assert.equal(codex.ownsThread(project, {id: 'one'}, home), true);
    assert.equal(codex.ownsThread({...project, codexId: 'b'}, {id: 'one'}, home), false);
    assert.equal(codex.ownsThread(project, {id: 'two'}, home), false);
    assert.equal(codex.ownsThread(project, {id: 'one'}, 'outside'), false);
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('mobile choices are checked against the local catalog before starting a turn', async () => {
  const path = await realpath(tmpdir());
  const codex = new RemoteCodex('');
  codex.runtime = {profile: path};
  const project = {path,profile:path};
  const calls = [];
  codex.rpc = async (method, params) => {
    calls.push({method,params});
    if (method === 'model/list') return {data: [false,true].map(hidden => ({
      model: hidden ? 'hidden' : 'demo', displayName: 'Demo', hidden, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{reasoningEffort:'medium'},{reasoningEffort:'high'}],
    }))};
    if (method === 'thread/start') return {thread:{id:randomUUID(),cwd:path}};
    if (method === 'turn/start') return {};
    throw Error(method);
  };
  const perform = command => codex.perform(project, command, () => true);
  const models = await perform({kind:'models'});
  assert.deepEqual(models, [{model:'demo',name:'Demo',defaultEffort:'medium',efforts:['medium','high']}]);
  const command = {kind:'send',id:randomUUID(),text:'检查图片',model:'demo',effort:'high',image:'data:image/jpeg;base64,YQ=='};
  await assert.rejects(perform({...command,model:'hidden'}), /不支持/);
  await assert.rejects(perform({...command,effort:'xhigh'}), /不支持/);
  assert.ok(calls.every(call => call.method === 'model/list'));
  await perform(command);
  const {method,params} = calls.at(-1);
  assert.equal(method,'turn/start');
  assert.equal(params.model,'demo');
  assert.equal(params.effort,'high');
  assert.deepEqual(params.input[1], {type:'image',url:command.image});
});

test('current SQLite sidebar takes precedence over stale JSON and unrelated scopes', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const home = await mkdtemp(join(tmpdir(), 'bridge-state-'));
  try {
    await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({'electron-saved-workspace-roots':[home]}));
    const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'));
    try {
      db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT)');
      const add = db.prepare('INSERT INTO settings VALUES (?, ?, ?)');
      add.run('global','local-projects',JSON.stringify({id:{name:'Current',rootPaths:[home]}}));
      add.run('other','local-projects','{}');
      add.run('global','unrelated','invalid json');
      assert.equal((await RemoteConnection.prototype.desktopProjects(home)).legacy[0].name, 'Current');
      db.exec("DELETE FROM settings WHERE scope='global'");
      assert.deepEqual((await RemoteConnection.prototype.desktopProjects(home)).legacy, []);
    } finally {db.close();}
  } finally {await rm(home,{recursive:true,force:true});}
});

async function disconnectedBridge(t) {
  const folder = await mkdtemp(join(tmpdir(), 'bridge-open-'));
  const account = randomUUID();
  const siteOrigin = 'https://remote.example';
  const bridge = new RemoteConnection({
    siteOrigin, file: join(folder,'remote.json'), shim: 'fixture',
    cloud: {
      getCachedUserId: () => account,
      remoteWorkspace: async path => path === 'poll' ? {commands: []} : {
        url: siteOrigin + '/remote#pair=' + 'a'.repeat(43),
        expiresAt: new Date(Date.now()+240000).toISOString(),
      },
    },
    launchChatGpt: async () => {},
  });
  bridge.environment = {read: async () => 'fixture'};
  bridge.codex = {ready:false, profile:null, connectionVersion:0, disconnect(){},
    async connect(){throw Error('offline');}};
  t.after(async () => {bridge.close(); await rm(folder,{recursive:true,force:true});});
  await bridge.status();
  return bridge;
}

test('opening web pairing attaches to an existing runtime without restarting', async t => {
  const bridge = await disconnectedBridge(t);
  bridge.codex.connect = async () => {bridge.codex.ready = true;};
  const restart = t.mock.fn();
  await bridge.openWeb(false, restart);
  assert.equal((await bridge.status()).ready,true);
  assert.equal(restart.mock.callCount(),0);
});

test('one restart across repeated opens, QR renewal and reconnect polling', async t => {
  const bridge = await disconnectedBridge(t);
  const gate = Promise.withResolvers();
  const restart = t.mock.fn(() => gate.promise);
  await bridge.poll();
  await bridge.openWeb(true, restart);
  assert.equal(restart.mock.callCount(),0);
  await bridge.openWeb(false, restart);
  const status = await bridge.status();
  assert.ok(status.pair);
  assert.equal(status.restarting,true);
  await bridge.openWeb(false, restart);
  await bridge.poll();
  gate.resolve();
  await bridge.restartTask;
  assert.equal((await bridge.status()).restarting,false);
  await bridge.openWeb(false, restart);
  assert.equal(restart.mock.callCount(),1);
});

test('restart errors leave pairing available and do not cause automatic retries', async t => {
  const bridge = await disconnectedBridge(t);
  const restart = t.mock.fn(async () => {throw Error('启动失败');});
  await bridge.openWeb(false, restart);
  await bridge.poll();
  const status = await bridge.status();
  assert.ok(status.pair);
  assert.equal(status.connectionIssue,'启动失败');
  assert.equal(status.restarting,false);
  assert.equal(restart.mock.callCount(),1);
});

test('account changes cancel a restart waiting for the environment broadcast', async t => {
  const bridge = await disconnectedBridge(t);
  const gate = Promise.withResolvers();
  bridge.notification = gate.promise;
  const restart = t.mock.fn();
  await bridge.openWeb(false, restart);
  bridge.options.cloud.getCachedUserId = () => null;
  gate.resolve();
  await bridge.restartTask;
  assert.equal(restart.mock.callCount(),0);
});

test('restored web access repairs a missing launcher and activates once per outage', async t => {
  const bridge = await disconnectedBridge(t);
  let path = null;
  bridge.environment = {
    read: async () => path,
    write: async (_, value) => {path = value;},
  };
  bridge.shimSettings = {read: async () => null, write: async () => {}};
  bridge.codex.shim = async () => {};
  const launch = t.mock.fn(async () => {});
  bridge.options.launchChatGpt = launch;
  await bridge.poll();
  assert.equal(path, null);
  bridge.preferences.web = true;
  await bridge.poll();
  assert.equal(path, 'fixture');
  assert.equal(launch.mock.callCount(), 0);
  bridge.disconnectedSince = Date.now() - 6000;
  await bridge.poll();
  await bridge.poll();
  assert.equal(launch.mock.callCount(), 1);
  bridge.codex.ready = true;
  await bridge.poll();
  assert.equal((await bridge.status()).ready, true);
  bridge.codex.ready = false;
  await bridge.poll();
  bridge.disconnectedSince = Date.now() - 6000;
  await bridge.poll();
  assert.equal(launch.mock.callCount(), 2);
});

test('a desktop that starts during the grace period is attached without activation', async t => {
  const bridge = await disconnectedBridge(t);
  bridge.preferences.web = true;
  const launch = t.mock.fn();
  bridge.options.launchChatGpt = launch;
  await bridge.poll();
  bridge.disconnectedSince = Date.now() - 6000;
  bridge.codex.connect = async () => {bridge.codex.ready = true;};
  await bridge.poll();
  assert.equal(launch.mock.callCount(), 0);
  assert.equal((await bridge.status()).ready, true);
});

test('recovery honors an unrelated custom CLI and cancels activation on logout', async t => {
  const bridge = await disconnectedBridge(t);
  bridge.preferences.web = true;
  bridge.environment.read = async () => 'other.exe';
  await bridge.poll();
  assert.match((await bridge.status()).connectionIssue, /启动路径/);
  bridge.environment.read = async () => 'fixture';
  const gate = Promise.withResolvers();
  bridge.notification = gate.promise;
  const launch = t.mock.fn();
  bridge.options.launchChatGpt = launch;
  bridge.disconnectedSince = Date.now() - 6000;
  await bridge.poll();
  bridge.options.cloud.getCachedUserId = () => null;
  gate.resolve();
  await bridge.poll();
  assert.equal(launch.mock.callCount(), 0);
});

test('an unresponsive loopback connection is dropped and can reconnect', async t => {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0, autoPong: false});
  const codex = new RemoteCodex('fixture');
  t.after(() => {
    codex.disconnect();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await new Promise(resolve => server.once('listening', resolve));
  server.on('connection', socket => socket.on('message', data => {
    const {method, id} = JSON.parse(data.toString());
    if (method === 'initialize') socket.send(JSON.stringify({id, result: {}}));
  }));
  codex.shim = async () => JSON.stringify({
    url: 'ws://127.0.0.1:' + server.address().port,
    token: Buffer.from('a'.repeat(64)).toString('base64'),
    profile: tmpdir(), pid: process.pid,
  });
  t.mock.timers.enable({apis: ['setInterval']});
  await codex.connect();
  assert.equal(codex.ready, true);
  t.mock.timers.tick(10000);
  assert.equal(codex.ready, true);
  t.mock.timers.tick(10000);
  assert.equal(codex.ready, false);
  await codex.connect();
  assert.equal(codex.ready, true);
});

test('launcher setup works signed out, preserves the previous path and never pairs', async t => {
  const bridge = await disconnectedBridge(t);
  bridge.options.cloud.getCachedUserId = () => null;
  bridge.options.cloud.remoteWorkspace = t.mock.fn();
  let path = 'custom-cli.exe';
  let previous = null;
  bridge.environment = {read: async () => path, write: async (_, next) => {path = next;}};
  bridge.shimSettings = {read: async () => previous, write: async (_, next) => {previous = next;}};
  const calls = [];
  bridge.codex.shim = async command => {calls.push(command);};
  await bridge.configureLauncher();
  assert.equal(path, 'fixture');
  assert.equal(previous, 'custom-cli.exe');
  assert.deepEqual(calls, ['--bridge-probe', '--bridge-notify']);
  await bridge.poll();
  assert.equal(bridge.options.cloud.remoteWorkspace.mock.callCount(), 0);
  await assert.rejects(bridge.status(), /登录/);
});

test('incompatible Codex leaves the original launch path intact', async t => {
  const bridge = await disconnectedBridge(t);
  bridge.environment = {read: async () => 'custom.exe', write: t.mock.fn()};
  bridge.codex.shim = async () => {throw Error('unsupported');};
  await assert.rejects(bridge.configureLauncher(), /不支持/);
  assert.equal(bridge.environment.write.mock.callCount(), 0);
});

test('remote attachments round-trip in chunks within the selected project', async t => {
  const {attachmentInput, fileCommand, projectReference} = await import('../dist-electron/remote-files.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-files-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const data = Buffer.alloc(524288, 77);
  const command = {kind:'upload', uploadId:randomUUID(), name:'测试 图.png', size:data.length+1};
  await fileCommand(root, {...command, offset:0, data:data.toString('base64')});
  const {path} = await fileCommand(root, {...command, offset:data.length, data:'AQ=='});
  assert.equal(projectReference(root, path), path);
  assert.equal((await attachmentInput(root, path))[0].type, 'localImage');
  const first = await fileCommand(root, {kind:'download', path, offset:0, stamp:0});
  assert.equal(first.data, data.toString('base64'));
  const last = await fileCommand(root, {kind:'download', path, offset:data.length, stamp:first.stamp});
  assert.equal(last.data, 'AQ==');
  assert.equal((await fileCommand(root, {kind:'files', folder:''}))[0].name, 'Bridge Files');
  for (const invalid of ['../private.pdf', '.config/key.txt', 'C:/other.docx', 'secret.exe']) {
    await assert.rejects(fileCommand(root, {kind:'download', path:invalid, offset:0, stamp:0}));
  }
});

test('remote transcript ignores tool records with string content', async () => {
  const path = await realpath(tmpdir());
  const codex = new RemoteCodex('');
  codex.runtime = {profile: path};
  const id = randomUUID();
  const items = [
    {id: 'u', type: 'userMessage', content: [{type: 'text', text: 'Read the file'}]},
    {id: 't', type: 'mcpToolCall', content: ['tool output']},
    {id: 'a', type: 'agentMessage', text: 'Done'},
  ];
  codex.rpc = async method => method === 'thread/read'
    ? {thread: {id, cwd: path}}
    : {data: [{id: 'turn', status: 'completed', items}]};
  const conversation = await codex.perform({path, profile: path}, {kind: 'read', threadId: id}, () => true);
  assert.deepEqual(conversation.messages.map(item => item.text), ['Read the file', 'Done']);
});

test('remote transfers accept files with arbitrary or missing extensions', async t => {
  const {attachmentInput, fileCommand, projectReference} = await import('../dist-electron/remote-files.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-file-types-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const name of ['Makefile', 'layout.typ']) {
    const upload = await fileCommand(root, {kind: 'upload', uploadId: randomUUID(), name, size: 1, offset: 0, data: 'AQ=='});
    assert.equal(projectReference(root, upload.path), upload.path);
    assert.deepEqual(await attachmentInput(root, upload.path), []);
    const folder = upload.path.split('/').slice(0, -1).join('/');
    assert.deepEqual(await fileCommand(root, {kind: 'files', folder}), [{name, directory: false}]);
    assert.equal((await fileCommand(root, {kind: 'download', path: upload.path, offset: 0, stamp: 0})).data, 'AQ==');
  }
});
