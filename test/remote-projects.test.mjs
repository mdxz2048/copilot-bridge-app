import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
    vault: {read: async () => null}, siteOrigin: null, launchChatGpt: async () => {}});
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
    assert.deepEqual(polls.at(-1).projects, [{id: saved[0].id, name: 'Current project'}]);
    assert.deepEqual(bridge.available().map(project => project.codexId), ['current']);
    await bridge.setProjectEnabled(saved[0].id, false);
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
