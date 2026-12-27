import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProviders } from './providers.mjs';
import { startBoard, startConnector } from './server.mjs';

const basicExecHelp = [
  '  -s, --sandbox <MODE>', '      --skip-git-repo-check', '      --ephemeral',
  '      --json', '  -o, --output-last-message <FILE>',
].join('\n');

test('the gateway serves and protects the original Board workspace backend', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agiconnector-board-'));
  const board = await startBoard(directory);
  const { server, origin, sessionToken } = await startConnector({ port: 0, board });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await board.close();
    await rm(directory, { recursive: true, force: true });
  });
  const headers = { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' };
  const path = origin + '/board/api/workspaces';
  assert.equal((await fetch(path)).status, 401);
  assert.equal((await fetch('http://127.0.0.1:' + board.port + '/workspaces')).status, 401);
  assert.deepEqual(await (await fetch(path, { headers })).json(), { workspaces: [] });
  const created = await fetch(path + '/local-board/register', {
    method: 'POST', headers,
    body: JSON.stringify({ client: 'local-client', board: { name: 'Fresh workspace' } }),
  });
  assert.equal(created.status, 201);
  const { workspaces } = await (await fetch(path, { headers })).json();
  assert.equal(workspaces[0].name, 'Fresh workspace');
});

test('a fresh installation can connect and chat with each provider independently', async t => {
  let codexConnected = false;
  let finishLogin;
  const mockKey = ['sk', 'ant', 'local_test_key_only'].join('-');
  const loginUrl = 'https://auth.openai.com/oauth/authorize?state=test&code_challenge=test';
  const accounts = createProviders({
    async runCodex(args, options) {
      if (args.join(' ') === 'login status') return { error: codexConnected ? null : { code: 1 } };
      if (args.join(' ') === 'exec --help') {
        return { stdout: basicExecHelp + '\n      --ignore-user-config\n      --ignore-rules\n      --no-subagents' };
      }
      if (args.join(' ') === 'login') {
        options.notice('Open https://other.example/oauth/authorize?state=test&code_challenge=test\n');
        options.notice('Open ' + loginUrl);
        return new Promise(resolve => {
          finishLogin = () => { codexConnected = true; resolve({ error: null }); };
        });
      }
      if (args[0] === 'logout') {
        codexConnected = false;
        return { error: null };
      }
      assert(args.includes('read-only'));
      assert(args.includes('features.shell_tool=false'));
      assert(args.includes('--ignore-user-config'));
      assert(!args.includes('--web-search'));
      if (options.input.includes('Check limit')) return { error: { code: 1 }, stderr: 'usage limit reached' };
      assert(options.input.includes('Hello'));
      return { error: null, stdout: JSON.stringify({
        type: 'item.completed', item: { type: 'agent_message', text: 'ChatGPT reply' },
      }) };
    },
    async request(url, options) {
      assert.equal(url.origin, 'https://api.anthropic.com');
      assert.equal(options.headers['x-api-key'], mockKey);
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'claude-sonnet-test' }] });
      assert.equal(url.pathname, '/v1/messages');
      assert.deepEqual(JSON.parse(options.body).messages, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
        { role: 'user', content: 'Follow up' },
      ]);
      return Response.json({ content: [{ type: 'text', text: 'Claude reply' }] });
    },
  });
  const { server, origin, sessionToken } = await startConnector({ port: 0, providers: accounts });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const app = (path, body, headers = {}) => fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Connector-Session': sessionToken, Origin: origin, 'Content-Type': 'application/json', ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const status = async () => (await app('/api/accounts')).json();
  const prompt = { provider: 'chatgpt', messages: [{ role: 'user', content: 'Hello' }] };

  assert.match(await (await fetch(origin)).text(), /AGI Connector/);
  assert.equal((await fetch(origin + '/api/accounts')).status, 401);
  const rejectedHost = await new Promise((resolve, reject) => {
    get(origin, { headers: { Host: 'unrelated.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(rejectedHost, 403);
  assert.equal((await app('/api/connect/chatgpt', {}, { Origin: 'https://unrelated.example' })).status, 403);
  assert.deepEqual(await status(), { chatgpt: { state: 'disconnected' }, claude: { state: 'disconnected' } });
  assert.equal((await app('/api/chat', prompt)).status, 409);

  assert.equal((await app('/api/connect/chatgpt', {})).status, 200);
  assert.deepEqual((await status()).chatgpt, { state: 'connecting', url: loginUrl });
  finishLogin();
  assert.equal((await status()).chatgpt.state, 'connected');
  assert.deepEqual(await (await app('/api/chat', prompt)).json(), { answer: 'ChatGPT reply' });
  const limited = await app('/api/chat', {
    provider: 'chatgpt', messages: [{ role: 'user', content: 'Check limit' }],
  });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /usage or rate limit/);
  assert.equal((await status()).claude.state, 'disconnected');

  assert.equal((await app('/api/connect/claude', { key: 'incorrect' })).status, 400);
  assert.equal((await app('/api/connect/claude', { key: mockKey })).status, 200);
  assert.deepEqual((await status()).claude, { state: 'connected', model: 'claude-sonnet-test' });
  assert.deepEqual(await (await app('/api/chat', {
    provider: 'claude',
    messages: [...prompt.messages, { role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Follow up' }],
  })).json(), { answer: 'Claude reply' });
  assert.equal((await app('/api/disconnect/chatgpt', {})).status, 200);
  assert.equal((await status()).claude.state, 'connected');
  assert.equal((await app('/api/disconnect/claude', {})).status, 200);
  assert.equal((await status()).claude.state, 'disconnected');
});

test('Talk can send with an older signed-in Codex CLI while keeping tools disabled', async () => {
  let launches = 0;
  let helpChecks = 0;
  const providers = createProviders({
    async runCodex(args, options) {
      if (args.join(' ') === 'login status') return {};
      if (args.join(' ') === 'exec --help') {
        helpChecks += 1;
        return { stdout: basicExecHelp };
      }
      if (args.join(' ') === 'mcp list --json') {
        return { stdout: JSON.stringify([{ name: 'local_fixture', enabled: true }]) };
      }
      launches += 1;
      for (const flag of ['--ignore-user-config', '--ignore-rules', '--web-search', '--no-subagents', '--disable']) {
        assert(!args.includes(flag), flag);
      }
      for (const option of [
        'read-only', 'never', 'web_search="disabled"', 'features.shell_tool=false',
        'mcp_servers.local_fixture.enabled=false', '--ephemeral',
      ]) assert(args.includes(option), option);
      assert.equal(options.captureReply, true);
      return { answer: 'Compatible reply' };
    },
  });
  const messages = [{ role: 'user', content: 'Hi' }];
  assert.equal(await providers.chat('chatgpt', messages), 'Compatible reply');
  assert.equal(await providers.chat('chatgpt', messages), 'Compatible reply');
  assert.equal(launches, 2);
  assert.equal(helpChecks, 1);
});

test('Board browser session, attachments, and Dot routes use the same local account and conversation state', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-ui-'));
  const providers = {
    accounts: async () => ({ chatgpt: { state: 'connected' }, claude: { state: 'disconnected' } }),
    chat: async (provider, messages) => {
      assert.equal(provider, 'chatgpt');
      assert.match(messages[0].content, /attachment check/);
      return 'Local reply';
    },
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  const entry = await fetch(origin + '/board/');
  assert.match(await entry.text(), /\/board\/assets\/local-entry\.mjs/);
  assert.equal((await fetch(origin + '/board/assets/board.mjs')).status, 200);
  const login = await fetch(origin + '/api/session', {
    method: 'POST', headers: { 'X-Connector-Session': sessionToken },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const call = async (path, body) => {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Cookie: cookie.split(';')[0], 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload;
  };
  const worker = '/superintellegence/api/board-workers/boards/test-board';
  const dots = '/board/api/dots/test-board';
  const files = worker + '/files/uploads';
  const content = Buffer.from('attachment check');
  const { upload } = await call(files, { client_id: randomUUID().replaceAll('-', ''),
    name: 'message.txt', size: content.length, mime: 'text/plain' });
  const chunk = { offset: 0, data: content.toString('base64') };
  assert.deepEqual(await call(files + '/' + upload.id + '/chunks', chunk),
    await call(files + '/' + upload.id + '/chunks', chunk));
  const { file } = await call(files + '/' + upload.id + '/complete', {});
  const body = { client_id: randomUUID(), text: 'Read this file', attachments: [file.id] };
  const first = await call(worker + '/talk/messages', body);
  const retry = await call(worker + '/talk/messages', body);
  assert.equal(first.message.id, retry.message.id);
  let thread;
  for (let tries = 0; tries < 20; tries += 1) {
    thread = await call(worker + '/talk');
    if (thread.messages.length === 2) break;
    await delay(10);
  }
  assert.equal(thread.messages[1].text, 'Local reply');
  assert.equal((await call(worker.replace('test-board', 'another-board') + '/talk')).messages.length, 0);
  const fork = await call(dots + '/primary/fork', { client_id: randomUUID(), name: 'Test fork' });
  assert.equal((await call(dots + '/' + fork.id)).messages.length, 2);
  const settings = await call(dots + '/' + fork.id + '/settings');
  assert.equal(settings.models[0].efforts[0].id, 'default');
  await call(dots + '/' + fork.id + '/close', {});
  assert.equal((await call(dots)).dots.find(dot => dot.id === fork.id).closed, true);
  await call(dots + '/' + fork.id + '/reopen', {});
  assert.equal((await call(dots + '/' + fork.id)).messages.length, 2);
});
