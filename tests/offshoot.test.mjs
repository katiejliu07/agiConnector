import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { applyChanges, cleanBoard } from '../assets/model.mjs';
import { createSync, renderedBoard } from '../assets/sync.mjs';
import { compactWorkerLayout, dashboardItems, isManagedWorker, workerTreeChanges } from '../assets/worker-tree.mjs';

const serverFile = new URL('../server.mjs', import.meta.url).href;
const origin = 'http://lambda-board-fixture.invalid';
const commandToken = 'command-fixture-capability-0123456789';
let temporary;
let service;

async function startServer(commandEnabled = true) {
  // Report the exact ephemeral port after the real server binds loopback.
  const wrapper = [
    'import http from "node:http";',
    'const listen = http.Server.prototype.listen;',
    'http.Server.prototype.listen = function(...args) {',
    '  this.once("listening", () => process.stdout.write(JSON.stringify(this.address()) + "\\n"));',
    '  return listen.apply(this, args);',
    '};',
    'await import(' + JSON.stringify(serverFile) + ');',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', wrapper], {
    cwd: temporary,
    env: { ...process.env, BOARD_DB: join(temporary, 'fixture.sqlite'), BOARD_PORT: '0',
      BOARD_ORIGINS: origin, BOARD_COMMAND_HOST_TOKEN: commandEnabled ? commandToken : '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let errorOutput = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errorOutput = (errorOutput + chunk).slice(-1200); });
  let timeout;
  try {
    const address = await new Promise((resolveAddress, reject) => {
      let line = '';
      timeout = setTimeout(() => reject(Error('Local fixture did not report a listening address')), 8000);
      child.once('error', reject);
      child.once('exit', code => reject(Error('Local fixture exited: ' + code + ' ' + errorOutput)));
      child.stdout.setEncoding('utf8').on('data', chunk => {
        line += chunk;
        if (!line.includes('\n')) return;
        try { resolveAddress(JSON.parse(line.split('\n')[0])); }
        catch (error) { reject(error); }
      });
    });
    assert.equal(address.address, '127.0.0.1');
    assert.ok(address.port > 0);
    return { child, url: 'http://127.0.0.1:' + address.port };
  } catch (error) {
    await stopServer({ child });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function stopServer(instance) {
  if (!instance || instance.child.exitCode !== null || instance.child.signalCode !== null) return;
  const exited = once(instance.child, 'exit');
  instance.child.kill();
  await exited;
}

function request(path, { secret, data, signal } = {}) {
  assert.ok(path.startsWith('/') && !path.startsWith('//'));
  return fetch(service.url + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      Origin: origin,
      ...(secret ? { Authorization: 'Bearer ' + secret } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: signal || AbortSignal.timeout(7000),
  });
}

async function json(path, options = {}, expected = 200) {
  const response = await request(path, options);
  const payload = await response.json();
  assert.equal(response.status, expected, path + ' response status');
  return payload;
}

const workspace = (id, action = '') => '/workspaces/' + id + (action ? '/' + action : '');
const create = (id, name = id) => json(workspace(id, 'register'), { data: { client: 'local-client', board: { name } } }, 201);
const edit = (id, opId, changes) => json(workspace(id, 'edit'), { data: { opId, changes } });

async function openEvents(path, timeout = 7000) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
  const response = await request(path, { signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    close() { controller.abort(); },
    async next() {
      while (true) {
        const cut = buffer.indexOf('\n\n');
        if (cut !== -1) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const match = /^event: (\w+)\ndata: ([\s\S]+)$/.exec(block);
          if (match) return { type: match[1], data: JSON.parse(match[2]) };
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += chunk.value;
      }
    },
  };
}

before(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'lambda-board-offshoot-'));
  service = await startServer();
});
after(async () => {
  await stopServer(service);
  if (temporary) {
    const target = resolve(temporary);
    assert.equal(dirname(target).toLowerCase(), resolve(tmpdir()).toLowerCase());
    assert.ok(basename(target).startsWith('lambda-board-offshoot-'));
    await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
});

test('health and empty isolated workspace roster', async () => {
  assert.deepEqual(await json('/health'), { ok: true });
  assert.deepEqual(await json('/workspaces'), { workspaces: [] });
});

test('registration preserves the existing workspace when retried', async () => {
  const original = await create('registration-board', 'Original');
  const repeated = await json(workspace('registration-board', 'register'), {
    data: { client: 'local-client', board: { name: 'Import candidate' } },
  });
  assert.deepEqual(repeated, original);
  assert.equal((await json('/workspaces')).workspaces.filter(row => row.id === 'registration-board').length, 1);
});

test('edits and operation identities remain scoped by Board', async () => {
  await create('scope-a', 'Alpha');
  await create('scope-b', 'Beta');
  await edit('scope-a', 'same-local-op', { meta: { name: 'Alpha edited' } });
  assert.equal((await json(workspace('scope-b'))).board.name, 'Beta');
  assert.equal((await edit('scope-b', 'same-local-op', { meta: { name: 'Beta edited' } })).revision, 1);
  assert.equal((await json(workspace('scope-a'))).board.name, 'Alpha edited');
});

test('legacy invite uses the correct synthetic credential', async () => {
  const left = await json('/boards', { data: { name: 'Fixture left' } }, 201);
  const right = await json('/boards', { data: { name: 'Fixture right' } }, 201);
  await json('/boards/' + left.id, {}, 404);
  await json('/boards/' + left.id, { secret: right.secret }, 404);
  assert.equal((await json('/boards/' + left.id, { secret: left.secret })).board.name, 'Fixture left');
});

test('32 concurrent independent edits produce 32 contiguous revisions', async () => {
  await create('concurrent-board');
  const results = await Promise.all(Array.from({ length: 32 }, (_, index) => edit(
    'concurrent-board', 'op-' + index,
    { items: [{ id: 'note-' + index, create: true, patch: { kind: 'note', title: 'Note ' + index } }] },
  )));
  assert.deepEqual(results.map(result => result.revision).sort((a, b) => a - b),
    Array.from({ length: 32 }, (_, index) => index + 1));
  const snapshot = await json(workspace('concurrent-board'));
  assert.equal(snapshot.board.items.length, 32);
  assert.equal(snapshot.revision, 32);
});

test('32 concurrent retries of one edit commit one revision', async () => {
  await create('parallel-duplicate-board');
  const change = { meta: { description: 'Single update' } };
  const results = await Promise.all(Array.from({ length: 32 }, () => edit('parallel-duplicate-board', 'one-op', change)));
  assert.ok(results.every(result => result.revision === 1));
  assert.equal((await json(workspace('parallel-duplicate-board'))).revision, 1);
});

test('live stream observes a commit and reconnect receives the current snapshot', async () => {
  await create('stream-board');
  let events = await openEvents(workspace('stream-board', 'events'));
  try {
    assert.equal((await events.next()).data.revision, 0);
    assert.equal((await events.next()).type, 'presence');
    await edit('stream-board', 'live-op', { meta: { name: 'Live update' } });
    const update = await events.next();
    assert.equal(update.type, 'board');
    assert.equal(update.data.revision, 1);
    assert.equal(update.data.board.name, 'Live update');
    events.close();
    await edit('stream-board', 'offline-1', { meta: { name: 'Offline update' } });
    await edit('stream-board', 'offline-2', { meta: { description: 'Final state' } });
    events = await openEvents(workspace('stream-board', 'events'));
    const recovered = await events.next();
    assert.equal(recovered.data.revision, 3);
    assert.equal(recovered.data.board.name, 'Offline update');
    assert.equal(recovered.data.board.description, 'Final state');
  } finally { events.close(); }
});

test('client sync drains an offline edit and consumes the committed state', async () => {
  const start = await create('client-sync-board', 'Before');
  const record = { ...start, site: true, pending: [
    { opId: 'offline-local-op', changes: { meta: { name: 'After sync' } } },
  ] };
  const originalFetch = globalThis.fetch;
  const interval = globalThis.setInterval;
  let client;
  const errors = [];
  const observed = [];
  try {
    globalThis.fetch = (path, options) => {
      assert.equal(typeof path, 'string');
      assert.ok(path.startsWith('/board/api/'));
      return originalFetch(service.url + path.slice('/board/api'.length), options);
    };
    globalThis.setInterval = (fn, timeout) => interval(fn, timeout).unref();
    client = createSync({
      onChange(next) { observed.push(next.revision); },
      onConnection() {},
      onPresence() {},
      onError(message) { errors.push(message); },
    });
    globalThis.setInterval = interval;
    assert.equal(renderedBoard(record).name, 'After sync');
    client.activate(record);
    for (let attempt = 0; attempt < 100 && record.pending.length; attempt++) await delay(15);
    assert.equal(record.pending.length, 0);
    assert.equal(record.board.name, 'After sync');
    assert.equal(record.revision, 1);
    assert.ok(observed.includes(1));
    assert.deepEqual(errors, []);
  } finally {
    client?.activate(null);
    globalThis.setInterval = interval;
    globalThis.fetch = originalFetch;
  }
});

test('archiving closes the stream and denies later edits', async () => {
  await create('archive-board');
  const events = await openEvents(workspace('archive-board', 'events'));
  try {
    assert.equal((await events.next()).type, 'board');
    assert.equal((await events.next()).type, 'presence');
    await json(workspace('archive-board', 'archive'), { data: {} });
    assert.equal(await events.next(), null);
    await json(workspace('archive-board'), {}, 404);
    await json(workspace('archive-board', 'edit'), { data: { opId: 'archived-op', changes: { meta: { name: 'Blocked' } } } }, 404);
    assert.equal((await json('/workspaces')).workspaces.find(row => row.id === 'archive-board').archived, 1);
  } finally { events.close(); }
});

test('server restart preserves committed state and recent operation identity', async () => {
  const id = 'restart-board';
  await create(id);
  const change = { meta: { name: 'Persisted' } };
  await edit(id, 'before-restart', change);
  await stopServer(service);
  service = await startServer();
  const restored = await json(workspace(id));
  assert.equal(restored.revision, 1);
  assert.equal(restored.board.name, 'Persisted');
  assert.equal((await edit(id, 'before-restart', change)).revision, 1);
});

test('agent tree preserves worker lineage, model identity, and root position', () => {
  const source = cleanBoard({ items: [
    { id: 'root-agent', kind: 'card', title: 'Root', x: 75, y: 40, w: 250, h: 70 },
    { id: 'note-a', kind: 'note', title: 'Owner note', x: -350, y: 25 },
  ] });
  const runs = [{ id: 'run-a', parentAgent: 'root-agent', workers: [
    { id: 'specialist', parent: 'lead', title: 'Specialist', status: 'running', model: 'desired-model', active_model: 'current-model' },
    { id: 'lead', title: 'Lead', status: 'running' },
  ] }];
  const first = compactWorkerLayout(applyChanges(source, workerTreeChanges(source, runs)));
  const nodes = first.items.filter(isManagedWorker);
  assert.equal(nodes.length, 2);
  const child = nodes.find(node => node.values.agent_worker === 'specialist');
  const parent = nodes.find(node => node.values.agent_worker === 'lead');
  assert.equal(child.values.agent_parent, parent.id);
  assert.equal(child.values.agent_model, 'current-model');
  assert.equal(child.values.agent_requested_model, 'desired-model');
  assert.equal(first.items.find(node => node.id === 'root-agent').x, 75);
  assert.equal(first.items.find(node => node.id === 'note-a').x, -350);
  assert.deepEqual(workerTreeChanges(first, runs).items, []);
  const cleared = compactWorkerLayout(applyChanges(first, { items: [
    { id: parent.id, patch: { values: { ...parent.values, dashboard_cleared: true } } },
  ] }));
  assert.ok(!dashboardItems(cleared).some(node => node.id === parent.id));
  assert.equal(cleared.items.find(node => node.id === child.id).values.agent_parent, parent.id);
});

test('an old operation identity survives revision growth and restart', {
  timeout: 25000,
}, async () => {
  const id = 'aged-replay-board';
  await create(id, 'Initial');
  const original = { meta: { name: 'Early edit' } };
  await edit(id, 'old-logical-op', original);
  for (let revision = 2; revision <= 900; revision++) {
    const result = await edit(id, 'turn-' + revision, { meta: { name: 'Revision ' + revision } });
    assert.equal(result.revision, revision);
  }
  await stopServer(service);
  service = await startServer();
  await edit(id, 'old-logical-op', original);
  const retained = await json(workspace(id));
  assert.equal(retained.revision, 900, 'an old retry must not advance the revision after restart');
  assert.equal(retained.board.name, 'Revision 900');
});


test('two server processes use the same edit receipts and Board revisions', async () => {
  const id = 'shared-database-receipts';
  await create(id);
  const second = await startServer();
  function write(index, opId, changes) {
    if (index % 2 === 0) return edit(id, opId, changes);
    return fetch(second.url + workspace(id, 'edit'), {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(7000), body: JSON.stringify({ opId, changes }),
    }).then(async response => {
      assert.equal(response.status, 200);
      return response.json();
    });
  }
  try {
    const retries = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      write(index, 'shared-retry', { meta: { name: 'Saved once' } })));
    assert.ok(retries.every(snapshot => snapshot.revision === 1));
    const edits = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      write(index, 'unique-' + index, { meta: { description: 'Write ' + index } })));
    assert.deepEqual(edits.map(snapshot => snapshot.revision).sort((a, b) => a - b),
      Array.from({ length: 24 }, (_, index) => index + 2));
    assert.equal((await json(workspace(id))).revision, 25);
  } finally {
    await stopServer(second);
  }
});


test('Linux room worker recovers a receipt and publishes one result after Board reconnect', {
  skip: process.env.BOARD_RUN_LINUX_FIXTURES !== '1', timeout: 75000
}, async () => {
  const { linuxRoomReconnect } = await import('./blueprint/linux-room-reconnect.mjs');
  await linuxRoomReconnect({ create, edit, openEvents, workspace, read: json });
});


const commandPath = (board, run = 'mission') => workspace(board) + '/command/' + run;
const commandRead = (board, run) => json(commandPath(board, run), { secret: commandToken });
const commandEdit = (board, opId, data, run, status = 200) =>
  json(commandPath(board, run), { secret: commandToken, data: { opId, ...data } }, status);
const commandStep = (id, needs, after = [], checks = ['evidence']) =>
  ({ id, title: id, needs, after, checks, tokens: 100 });
const commandPlan = (steps, limits = {}) =>
  ({ goal: 'Produce a checked Board deliverable', parallel: 2, newWorkers: 2, budget: 800, steps, ...limits });
const commandWorker = (id, capabilities, status = 'idle') => ({ id, capabilities, status });
const commandStepState = (result, step) => result.steps.find(item => item.id === step);
const verified = (step, assignment, checks = ['evidence']) => ({
  action: 'verify', step, attempt: assignment.attempt, worker: assignment.worker, checks, evidence: ['artifact-' + step],
});

test('Command reuses and adds only eligible workers, waits for checks, and stops on verified completion', async () => {
  const board = 'command-checked-path';
  await create(board);
  const plan = commandPlan([
    commandStep('left', ['research']), commandStep('right', ['benchmark']),
    commandStep('deliver', ['review'], ['left', 'right'], ['verified-sources', 'reviewed']),
  ]);
  const inventory = {
    action: 'schedule', slots: 3,
    workers: [commandWorker('scout', ['research']), commandWorker('reviewer', ['review'])],
    profiles: [{ id: 'tester', capabilities: ['benchmark'] }],
  };
  await commandEdit(board, 'submit', { action: 'submit', plan });
  let snapshot = await commandEdit(board, 'schedule-first', inventory);
  const left = commandStepState(snapshot, 'left').assignment;
  const right = commandStepState(snapshot, 'right').assignment;
  assert.equal(left.worker, 'scout');
  assert.equal(left.kind, 'reuse');
  assert.equal(right.kind, 'spawn');
  assert.equal(right.profile, 'tester');
  assert.equal(commandStepState(snapshot, 'deliver').waiting, 'prerequisites');
  assert.equal(snapshot.reserved, 200);
  assert.deepEqual(await commandEdit(board, 'schedule-first', inventory), snapshot);
  await commandEdit(board, 'schedule-first', { ...inventory, slots: 4 }, undefined, 409);
  await commandEdit(board, 'wrong-worker', { ...verified('right', right), worker: 'scout' }, undefined, 409);
  await commandEdit(board, 'verify-left', verified('left', left));
  assert.equal(commandStepState(await commandEdit(board, 'schedule-middle', inventory), 'deliver').waiting, 'prerequisites');
  await commandEdit(board, 'verify-right', verified('right', right));

  snapshot = await commandEdit(board, 'schedule-last', inventory);
  const last = commandStepState(snapshot, 'deliver').assignment;
  assert.equal(last.worker, 'reviewer');
  const incomplete = verified('deliver', last, ['reviewed']);
  await commandEdit(board, 'partial-check', incomplete, undefined, 409);
  assert.equal(commandStepState(await commandRead(board), 'deliver').state, 'active');
  const receipt = verified('deliver', last, ['reviewed', 'verified-sources']);
  const done = await commandEdit(board, 'verify-last', receipt);
  assert.equal(done.state, 'complete');
  assert.equal(done.spawned, 1);
  assert.equal(done.reserved, 300);
  assert.deepEqual(await commandEdit(board, 'schedule-after-completion', { action: 'schedule' }), done);

  await stopServer(service);
  service = await startServer();
  assert.deepEqual(await commandEdit(board, 'verify-last', receipt), done);
  assert.deepEqual(await commandRead(board), done);
});

test('Command queues qualified busy workers across runs and preserves scarce skills', async () => {
  const board = 'command-queues';
  await create(board);
  const plan = commandPlan([commandStep('flexible', ['read']), commandStep('limited', ['review'])]);
  const inventory = {
    action: 'schedule', slots: 3,
    workers: [commandWorker('cross-trained', ['read', 'review']), commandWorker('reader', ['read'])],
    profiles: [{ id: 'new-reviewer', capabilities: ['review'] }],
  };
  await commandEdit(board, 'submit', { action: 'submit', plan });
  const first = await commandEdit(board, 'schedule', inventory);
  assert.equal(commandStepState(first, 'flexible').assignment.worker, 'reader');
  assert.equal(commandStepState(first, 'limited').assignment.worker, 'cross-trained');
  const other = 'another-mission';
  await commandEdit(board, 'submit', { action: 'submit', plan: commandPlan([commandStep('review', ['review'])]) }, other);
  const waiting = await commandEdit(board, 'wait', inventory, other);
  assert.equal(commandStepState(waiting, 'review').waiting, 'worker-busy');
  assert.equal(waiting.spawned, 0);

  await commandEdit(board, 'verify', verified('limited', commandStepState(first, 'limited').assignment));
  const assigned = await commandEdit(board, 'try-again', inventory, other);
  assert.equal(commandStepState(assigned, 'review').assignment.worker, 'cross-trained');
});

test('Command matches flexible workers without stranding a ready step', async () => {
  const board = 'command-matching';
  await create(board);
  await commandEdit(board, 'submit', { action: 'submit', plan: commandPlan([
    commandStep('alpha', ['alpha']), commandStep('beta-one', ['beta']), commandStep('beta-two', ['beta']),
  ], { parallel: 3 }) });
  const result = await commandEdit(board, 'reuse', {
    action: 'schedule', slots: 3, workers: [
      commandWorker('dual', ['alpha', 'beta']),
      commandWorker('only-alpha', ['alpha', 'spare']),
      commandWorker('only-beta', ['beta', 'spare']),
    ],
  });
  assert.equal(commandStepState(result, 'alpha').assignment.worker, 'only-alpha');
  assert.equal(result.steps.filter(step => step.state === 'active').length, 3);
  assert.equal(result.spawned, 0);
});

test('Command reassigns only changed work and waits for cancellation acknowledgement', async () => {
  const board = 'command-replan';
  await create(board);
  const current = commandPlan([
    commandStep('gather', ['read']), commandStep('write', ['read'], ['gather']),
    commandStep('check', ['review'], ['write']),
  ]);
  const inventory = {
    action: 'schedule', slots: 1, workers: [commandWorker('writer', ['read', 'review'])],
  };
  await commandEdit(board, 'submit', { action: 'submit', plan: current });
  const first = await commandEdit(board, 'schedule-first', inventory);
  await commandEdit(board, 'verify-first', verified('gather', commandStepState(first, 'gather').assignment));
  const started = await commandEdit(board, 'schedule-second', inventory);
  const revoked = commandStepState(started, 'write').assignment;
  const changed = commandPlan([
    current.steps[0], commandStep('write', ['read'], ['gather'], ['new-check']),
    current.steps[2],
  ]);
  const edit = { action: 'revise', version: started.version, plan: changed };
  await commandEdit(board, 'outdated-plan', { ...edit, version: started.version - 1 }, undefined, 409);
  const revised = await commandEdit(board, 'revise-plan', edit);
  assert.equal(commandStepState(revised, 'gather').state, 'verified');
  assert.equal(commandStepState(revised, 'write').state, 'pending');
  assert.deepEqual(revised.cancelling, [revoked]);
  await commandEdit(board, 'late-output', verified('write', revoked), undefined, 409);
  const waiting = await commandEdit(board, 'wait-for-cancel', inventory);
  assert.equal(commandStepState(waiting, 'write').waiting, 'worker-busy');
  await commandEdit(board, 'cancelled', { action: 'cancelled', attempt: revoked.attempt, worker: revoked.worker });
  const reassigned = await commandEdit(board, 'reassign', inventory);
  const next = commandStepState(reassigned, 'write').assignment;
  assert.equal(next.worker, revoked.worker);
  assert.notEqual(next.attempt, revoked.attempt);
  assert.equal(reassigned.reserved, 300);
  await commandEdit(board, 'finish-revised', verified('write', next, ['new-check']));
  const checking = await commandEdit(board, 'ready-for-check', inventory);
  const check = commandStepState(checking, 'check').assignment;
  await commandEdit(board, 'check-failed', {
    action: 'fail', step: 'check', attempt: check.attempt, worker: check.worker, reason: 'Fixture failed review',
  });
  const blocked = await commandEdit(board, 'scope-correction', inventory);
  assert.equal(blocked.state, 'blocked');
  assert.equal(commandStepState(blocked, 'check').state, 'blocked');
  assert.equal(blocked.attempt, checking.attempt);
});

test('Command rejects invalid plans, keeps Board scope, and respects worker and workload budgets', async () => {
  const board = 'command-boundary';
  const other = 'command-other-board';
  await create(board);
  await create(other);
  const cycle = commandPlan([commandStep('a', ['read'], ['b']), commandStep('b', ['read'], ['a'])]);
  await commandEdit(board, 'cycle', { action: 'submit', plan: cycle }, undefined, 400);
  const plan = commandPlan([
    commandStep('run', ['read']), commandStep('more', ['read'], ['run']),
  ], { budget: 100, newWorkers: 0 });
  await json(commandPath(board), { data: { opId: 'fake', action: 'submit', plan } }, 403);
  await commandEdit(board, 'submit', { action: 'submit', plan });
  await json(commandPath(other), { secret: commandToken }, 404);

  let state = await commandEdit(board, 'spawn-rejected', {
    action: 'schedule', slots: 1, workers: [], profiles: [{ id: 'reader', capabilities: ['read'] }],
  });
  assert.equal(commandStepState(state, 'run').waiting, 'new-worker-limit');
  await commandEdit(board, 'unavailable-slots', {
    action: 'schedule', slots: 0, workers: [commandWorker('reader', ['read'])],
  });
  assert.equal(commandStepState(await commandRead(board), 'run').waiting, 'capacity');
  const inventory = { action: 'schedule', slots: 1, workers: [commandWorker('reader', ['read'])] };
  state = await commandEdit(board, 'reuse-reader', inventory);
  await commandEdit(board, 'verify-run', verified('run', commandStepState(state, 'run').assignment));
  const budget = await commandEdit(board, 'budget-rejected', inventory);
  assert.equal(commandStepState(budget, 'more').waiting, 'token-budget');
  assert.equal(budget.reserved, 100);
  assert.equal(budget.state, 'incomplete');
  await json(workspace(board, 'archive'), { data: {} });
  await json(commandPath(board), { secret: commandToken }, 404);
});

test('two Command servers reserve the same ready step only once', async () => {
  const board = 'command-concurrency';
  await create(board);
  await commandEdit(board, 'submit', { action: 'submit', plan: commandPlan([commandStep('task', ['test'])]) });
  const input = { action: 'schedule', slots: 1, workers: [], profiles: [{ id: 'test', capabilities: ['test'] }] };
  const second = await startServer();
  try {
    const [first, raced] = await Promise.all([
      commandEdit(board, 'schedule-first', input),
      fetch(second.url + commandPath(board), {
        method: 'POST',
        headers: { Origin: origin, Authorization: 'Bearer ' + commandToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'schedule-second', ...input }),
        signal: AbortSignal.timeout(7000),
      }).then(async result => {
        assert.equal(result.status, 200);
        return result.json();
      }),
    ]);
    assert.deepEqual(first, raced);
    assert.equal(first.attempt, 1);
    assert.equal(first.spawned, 1);
    assert.equal(first.reserved, 100);
  } finally {
    await stopServer(second);
  }
});

test('Command inspector feed replays scoped native handoffs and falls back after retention', async () => {
  const board = 'command-inspector';
  const another = 'other-inspector';
  await create(board);
  await create(another);
  const plan = commandPlan([commandStep('calculate', ['calculate'])]);
  const feed = commandPath(board) + '/feed';
  const access = { secret: commandToken };
  const read = after => json(feed + (after === undefined ? '' : '?after=' + after), access);
  await json(feed, {}, 403);
  await commandEdit(board, 'submit', { action: 'submit', plan });
  const initial = await read();
  assert.deepEqual(initial, {
    schema: 1, boardId: board, runId: 'mission', version: 1, mode: 'snapshot',
    view: { state: 'waiting', workers: [] },
  });
  const scheduled = await commandEdit(board, 'schedule', {
    action: 'schedule', slots: 1, workers: [], profiles: [{ id: 'calculator', capabilities: ['calculate'] }],
  });
  const assignment = scheduled.steps[0].assignment;
  const handoff = { action: 'handoff', step: 'calculate', attempt: assignment.attempt,
    worker: assignment.worker, nativeTask: 'native-fixture-id' };
  const placed = await commandEdit(board, 'handoff', handoff);
  await commandEdit(board, 'wrong-handoff', { ...handoff, nativeTask: 'rebound' }, undefined, 409);
  await commandEdit(board, 'wrong-evidence', verified('calculate', assignment), undefined, 409);
  const result = { ...verified('calculate', assignment), evidence: ['native-native-fixture-id'], summary: '13' };
  const completed = await commandEdit(board, 'verified', result);
  assert.deepEqual(await commandEdit(board, 'verified', result), completed);
  assert.equal(completed.version, placed.version + 1);
  const replay = await read(initial.version);
  assert.deepEqual(replay.events.map(event => [event.version, event.action]), [[2, 'schedule'], [3, 'handoff'], [4, 'verify']]);
  assert.deepEqual(replay.events.at(-1).view.workers[0], {
    id: handoff.nativeTask, worker: assignment.worker, attempt: assignment.attempt, state: 'verified',
    title: 'calculate', result: { checks: ['evidence'], evidence: result.evidence, summary: '13' },
  });
  assert.deepEqual((await read(completed.version)).events, []);
  await json(commandPath(another) + '/feed', access, 404);
  await json(feed + '?after=-1', access, 400);
  await json(feed + '?after=9007199254740992', access, 400);

  let current = completed;
  for (let i = 1; i <= 65; i++) {
    current = await commandEdit(board, 'revise-' + i, {
      action: 'revise', version: current.version, plan: { ...plan, budget: plan.budget + i },
    });
  }
  await stopServer(service);
  service = await startServer();
  const reset = await read(initial.version);
  assert.equal(reset.mode, 'snapshot');
  assert.equal(reset.version, current.version);
  assert.deepEqual(reset.view, replay.events.at(-1).view);
});

test('Command admits full runtime cost and settles cached input once from the recorded probe', async () => {
  const board = 'command-metered';
  await create(board);
  const plan = commandPlan([
    { ...commandStep('first', ['calculate']), tokens: 200, outputTokens: 32 },
    { ...commandStep('second', ['calculate'], ['first']), tokens: 200, outputTokens: 32 },
  ], { metered: true, budget: 1000 });
  const bounds = { runtime: 'recorded-probe', inputOverhead: 12776 };
  const schedule = { action: 'schedule', slots: 1, workers: [],
    profiles: [{ id: 'calculator', capabilities: ['calculate'], metering: bounds }] };
  await commandEdit(board, 'submit', { action: 'submit', plan });
  let view = await commandEdit(board, 'too-small', schedule);
  assert.equal(view.state, 'incomplete');
  assert.equal(view.attempt, 0);
  assert.equal(view.reserved, 0);
  assert.equal(view.steps[0].requiredTokens, 13008);
  assert.equal(view.steps[0].waiting, 'token-budget');
  view = await commandEdit(board, 'fund', { action: 'revise', version: view.version, plan: { ...plan, budget: 25789 } });
  view = await commandEdit(board, 'unbounded', { ...schedule,
    workers: [commandWorker('idle', ['calculate'])], profiles: [{ id: 'unbounded', capabilities: ['calculate'] }],
  });
  assert.equal(view.steps[0].waiting, 'bounded-runtime-unavailable');
  view = await commandEdit(board, 'reserve', schedule);
  const lease = view.steps[0].assignment;
  assert.equal(lease.tokens, 13008);
  assert.deepEqual(lease.limits, { ...bounds, inputTokens: 12976, outputTokens: 32 });
  await commandEdit(board, 'bind', { action: 'handoff', step: 'first', attempt: lease.attempt,
    worker: lease.worker, nativeTask: 'probe-one' });
  const result = { ...verified('first', lease), evidence: ['native-probe-one'] };
  await commandEdit(board, 'missing-usage', result, undefined, 409);
  const unknown = await commandEdit(board, 'hold-unknown', { action: 'usage-unknown', attempt: lease.attempt, worker: lease.worker });
  assert.equal(unknown.state, 'blocked');
  assert.equal(unknown.reserved, 13008);
  assert.equal(unknown.steps[0].assignment.usagePending, true);
  assert.deepEqual(await commandEdit(board, 'schedule-while-unknown', schedule), unknown);
  const usage = { inputTokens: 12776, cachedInputTokens: 8704, outputTokens: 5 };
  await commandEdit(board, 'bad-cache', { ...result, usage: { ...usage, cachedInputTokens: 12777 } }, undefined, 400);
  const settled = await commandEdit(board, 'settle', { ...result, usage });
  assert.equal(settled.reserved, 12781);
  assert.deepEqual(settled.usage, usage);
  assert.deepEqual(settled.steps[0].receipt.usage, usage);
  assert.deepEqual(await commandEdit(board, 'settle', { ...result, usage }), settled);
  await commandEdit(board, 'second-receipt-key', { ...result, usage }, undefined, 409);
  await stopServer(service);
  service = await startServer();
  assert.deepEqual(await commandEdit(board, 'settle', { ...result, usage }), settled);
  const next = await commandEdit(board, 'reuse-released-budget', schedule);
  assert.equal(next.steps[1].assignment.tokens, 13008);
  assert.equal(next.reserved, 25789);
});

test('Command records the full observed charge and blocks if a capped runtime overruns', async () => {
  const board = 'command-usage-overrun';
  await create(board);
  const plan = commandPlan([{ ...commandStep('count', ['calculate']), tokens: 1, outputTokens: 4 }], {
    metered: true, budget: 12781,
  });
  await commandEdit(board, 'submit', { action: 'submit', plan });
  const scheduled = await commandEdit(board, 'reserve', { action: 'schedule', slots: 1, workers: [],
    profiles: [{ id: 'calculator', capabilities: ['calculate'], metering: { runtime: 'recorded-probe', inputOverhead: 12776 } }],
  });
  const lease = scheduled.steps[0].assignment;
  await commandEdit(board, 'bind', { action: 'handoff', step: 'count', attempt: lease.attempt,
    worker: lease.worker, nativeTask: 'overrun-probe' });
  const result = { ...verified('count', lease), evidence: ['native-overrun-probe'],
    usage: { inputTokens: 12776, cachedInputTokens: 0, outputTokens: 5 } };
  const overrun = await commandEdit(board, 'overrun', result);
  assert.equal(overrun.state, 'blocked');
  assert.equal(overrun.budgetOverrun, true);
  assert.equal(overrun.reserved, 12781);
  assert.equal(overrun.usage.outputTokens, 5);
  assert.equal(overrun.steps[0].receipt, undefined);
  assert.deepEqual(await commandEdit(board, 'overrun', result), overrun);
});

test('Command API is disabled without a configured host credential', async () => {
  const other = await startServer(false);
  try {
    const response = await fetch(other.url + commandPath('command-boundary'), {
      headers: { Origin: origin, Authorization: 'Bearer ' + commandToken },
      signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 404);
  } finally {
    await stopServer(other);
  }
});
