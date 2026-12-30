import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withTaskAcknowledgment } from '../assets/task-acknowledgment.mjs';
import { createProviders, requestError } from './providers.mjs';
import { startBoard, startConnector } from './server.mjs';
import { createTalk } from './talk.mjs';
import { createTeams } from './teams.mjs';
import { createTerminals } from './terminal.mjs';

const basicExecHelp = [
  '  -s, --sandbox <MODE>', '      --skip-git-repo-check', '      --ephemeral',
  '      --json', '  -o, --output-last-message <FILE>', '  -m, --model <MODEL>',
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
  const signedOut = await fetch(path);
  assert.equal(signedOut.status, 401);
  assert.equal((await signedOut.json()).code, 'local_session_required');
  assert.equal((await fetch('http://127.0.0.1:' + board.port + '/workspaces')).status, 401);
  const browser = await fetch(origin + '/api/session', { method: 'POST', headers });
  const cookie = browser.headers.get('set-cookie').split(';')[0];
  assert.equal(cookie, 'agi_board_session_' + new URL(origin).port + '=' + sessionToken);
  assert.equal((await fetch(path, { headers: { Cookie: cookie } })).status, 200);
  assert.deepEqual(await (await fetch(path, { headers })).json(), { workspaces: [] });
  const created = await fetch(path + '/local-board/register', {
    method: 'POST', headers,
    body: JSON.stringify({ client: 'local-client', board: { name: 'Fresh workspace' } }),
  });
  assert.equal(created.status, 201);
  const { workspaces } = await (await fetch(path, { headers })).json();
  assert.equal(workspaces[0].name, 'Fresh workspace');
});

test('a fresh installation can use both provider connections without mixing credentials', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-providers-'));
  let codexConnected = false;
  let loginChecks = 0;
  let finishLogin;
  let claudeFailure;
  const selectedClaude = 'claude-opus-test';
  const claudeModels = [{ id: 'claude-sonnet-test', label: 'Claude Sonnet test' }, { id: selectedClaude, label: 'Claude Opus test' }];
  const claudeOnlyCalls = [];
  const mockKey = ['sk', 'ant', 'local_test_key_only'].join('-');
  const loginUrl = 'https://auth.openai.com/oauth/authorize?state=test&code_challenge=test';
  const accounts = createProviders({
    state,
    async runCodex(args, options) {
      if (args.join(' ') === 'login status') {
        loginChecks++;
        return { error: codexConnected ? null : { code: 1 } };
      }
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
      if (options.input.includes('Check the Codex model')) assert(args.includes('--model=gpt-6.2-astra'));
      else assert(options.input.includes('Hello'));
      return { error: null, stdout: JSON.stringify({
        type: 'item.completed', item: { type: 'agent_message', text: 'ChatGPT reply' },
      }) };
    },
    async request(url, options) {
      assert.equal(url.origin, 'https://api.anthropic.com');
      assert.equal(options.headers['x-api-key'], mockKey);
      if (url.pathname === '/v1/models') return Response.json({ data: claudeModels.map(({ id, label }) => ({ id, display_name: label })) });
      assert.equal(url.pathname, '/v1/messages');
      if (claudeFailure) return new Response(null, claudeFailure);
      const { messages, model } = JSON.parse(options.body);
      const prompt = messages.at(-1).content;
      if (prompt === 'Use the selected Claude model' || prompt.startsWith('Root assigned') || prompt.startsWith('Act as Root. Integrate')) {
        claudeOnlyCalls.push(model);
        return Response.json({ content: [{ type: 'text', text: 'Claude-only reply' }] });
      }
      assert.equal(model, 'claude-sonnet-test');
      assert.deepEqual(messages, [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
        { role: 'user', content: 'Follow up' },
      ]);
      return Response.json({ content: [{ type: 'text', text: 'Claude reply' }] });
    },
  });
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers: accounts });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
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
  const checksBefore = loginChecks;
  const simultaneous = await Promise.all(Array.from({ length: 12 }, () => accounts.status('chatgpt')));
  assert(simultaneous.every(result => result.state === 'connected'));
  assert.equal(loginChecks, checksBefore + 1);
  assert.deepEqual(await (await app('/api/chat', prompt)).json(), { answer: 'ChatGPT reply' });
  const limited = await app('/api/chat', {
    provider: 'chatgpt', messages: [{ role: 'user', content: 'Check limit' }],
  });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /usage or rate limit/);
  assert.equal((await status()).claude.state, 'disconnected');

  assert.equal((await app('/api/connect/claude', { key: 'incorrect' })).status, 400);
  assert.equal((await app('/api/profiles/claude/connect', { key: mockKey })).status, 200);
  assert.deepEqual((await status()).claude, { state: 'connected', model: 'claude-sonnet-test', models: claudeModels });
  const { profiles } = await (await app('/api/profiles')).json();
  assert.deepEqual(profiles.map(({ id, state }) => [id, state]), [
    ['chatgpt', 'connected'], ['claude', 'connected'],
  ]);
  assert(!JSON.stringify(profiles).includes(mockKey));
  const claudePrompt = {
    provider: 'claude', accountId: 'claude',
    messages: [...prompt.messages, { role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Follow up' }],
  };
  const replies = await Promise.all([app('/api/chat', { ...prompt, accountId: 'chatgpt' }), app('/api/chat', claudePrompt)]);
  assert.deepEqual(replies.map(response => response.status), [200, 200]);
  assert.deepEqual(await Promise.all(replies.map(response => response.json())), [
    { answer: 'ChatGPT reply' }, { answer: 'Claude reply' },
  ]);
  assert.equal((await app('/api/chat', { ...prompt, accountId: 'claude' })).status, 400);
  assert.equal((await app('/api/chat', { ...claudePrompt, accountId: 'chatgpt' })).status, 400);

  const dotBoard = '/board/api/dots/model-choices';
  const created = await (await app(dotBoard + '/create', { provider: 'codex' })).json();
  const codexDot = dotBoard + '/' + created.id;
  const codexChoice = 'account:chatgpt:gpt-6.2-astra';
  const codexSettings = await (await app(codexDot + '/settings')).json();
  assert(codexSettings.models.some(model => model.id === codexChoice));
  assert.equal((await app(codexDot + '/settings', { model: codexChoice, effort: 'medium' })).status, 200);
  assert.equal((await (await app(codexDot + '/settings')).json()).model, codexChoice);
  assert.equal((await app(codexDot + '/messages', { client_id: randomUUID(), text: 'Check the Codex model' })).status, 200);
  let codexReply;
  for (let i = 0; i < 50 && !codexReply; i++) {
    codexReply = (await (await app(codexDot)).json()).messages.find(message => message.role === 'assistant');
    if (!codexReply) await delay(15);
  }
  assert.equal(codexReply?.text, 'ChatGPT reply');
  for (const [statusCode, expected, guidance] of [
    [429, 429, /after 15 seconds/], [529, 503, /temporarily unavailable/], [403, 403, /workspace access/],
  ]) {
    claudeFailure = { status: statusCode, headers: statusCode === 429 ? { 'Retry-After': '15' } : {} };
    const failed = await app('/api/chat', claudePrompt);
    assert.equal(failed.status, expected);
    assert.match((await failed.json()).error, guidance);
    assert.equal((await status()).claude.state, 'connected');
  }
  claudeFailure = undefined;
  assert.deepEqual(await (await app('/api/chat', claudePrompt)).json(), { answer: 'Claude reply' });
  claudeFailure = { status: 401 };
  assert.equal((await app('/api/chat', claudePrompt)).status, 409);
  assert.deepEqual(await (await status()).claude, { state: 'disconnected' });
  assert.equal((await status()).chatgpt.state, 'connected');
  claudeFailure = undefined;
  await app('/api/connect/claude', { key: mockKey });
  assert.equal((await app('/api/disconnect/chatgpt', {})).status, 200);
  assert.equal((await status()).claude.state, 'connected');

  const dot = '/board/api/dots/claude-only/primary';
  const initial = await (await app(dot)).json();
  assert.equal(initial.dot.provider, 'claude');
  assert.equal(initial.capabilities.send, true);
  const selection = 'account:claude:' + selectedClaude;
  const choices = await (await app(dot + '/settings')).json();
  assert(choices.models.some(choice => choice.id === selection && choice.provider === 'claude'));
  assert.equal((await app(dot + '/settings', { model: selection, effort: 'default' })).status, 200);
  assert.equal((await (await app(dot + '/settings')).json()).model, selection);
  const send = (text, team) => app(dot + '/messages', { client_id: randomUUID(), text, team });
  assert.equal((await send('Use the selected Claude model')).status, 200);
  assert.equal((await send('/team Verify a Claude-only team', [{ title: 'Reviewer', task: 'Check the reply.' }])).status, 200);
  for (let i = 0; i < 50 && claudeOnlyCalls.length < 3; i++) await delay(15);
  assert.deepEqual(claudeOnlyCalls, [selectedClaude, selectedClaude, selectedClaude]);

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
      if (launches === 2) {
        assert.match(options.input, /Complete the owner’s request in this reply/);
        assert.match(options.input, /Deliver the requested draft now/);
      }
      return { answer: 'Compatible reply' };
    },
  });
  const messages = [{ role: 'user', content: 'Hi' }];
  assert.equal(await providers.chat('chatgpt', messages), 'Compatible reply');
  assert.equal(await providers.chat('chatgpt', messages, undefined, { completeTalkReply: true, finishDraft: true }), 'Compatible reply');
  assert.equal(launches, 2);
  assert.equal(helpChecks, 1);
});

test('Board browser session, attachments, and Dot routes use the same local account and conversation state', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-ui-'));
  const providers = {
    accounts: async () => ({ chatgpt: { state: 'connected' }, claude: { state: 'disconnected' } }),
    chat: async (provider, messages, signal, options) => {
      assert.equal(provider, 'chatgpt');
      if (options.instructions) {
        assert.deepEqual(messages, [{ role: 'user', content: 'Read this file\n\n[Files attached]' }]);
        return 'null';
      }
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

test('Dots look up peers and deliver notes without merging Board conversations', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-dot-context-'));
  const calls = [];
  const providers = {
    accounts: async () => ({ chatgpt: { state: 'connected' }, claude: { state: 'connected' } }),
    async chat(provider, messages, signal, options) {
      calls.push({ provider, text: messages.at(-1).content, routing: Boolean(options.instructions),
        instructions: options.instructions, messageCount: messages.length });
      if (messages.at(-1).content.endsWith('What is Research Dot working on?')) return 'Research Dot is discussing a CSV import of heron-orders.';
      return options.instructions?.includes('return only null') ? 'null' : 'Reply from ' + provider;
    },
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  const path = '/board/api/dots/peer-board';
  async function call(path, data) {
    const response = await fetch(origin + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function talk(dot, text, client = randomUUID()) {
    const { message } = await call(dot + '/messages', { client_id: client, text });
    for (let i = 0; i < 80; i++) {
      const { messages } = await call(dot);
      const owner = messages.findIndex(row => row.id === message.id);
      if (messages[owner]?.status === 'seen' && messages[owner + 1]?.role === 'assistant') return messages[owner + 1].text;
      await delay(20);
    }
    assert.fail('Dot did not reply: ' + text);
  }
  const main = path + '/primary';
  const peer = path + '/' + (await call(path + '/create', { name: 'Research Dot', provider: 'claude' })).id;
  const other = '/board/api/dots/other-board/primary';
  assert.match(await talk(main, 'List Dots'), /Research Dot/);
  await talk(main, 'Project codename is Osprey-7d9a. We are migrating the billing database.');
  await talk(peer, 'My ordinary thread is about a heron-orders CSV import.');
  assert.equal(calls.at(-1).text, 'My ordinary thread is about a heron-orders CSV import.');

  await talk(main, 'What is Research Dot working on?');
  assert.match(calls.at(-1).text, /My ordinary thread/);
  // Enough later Dot coordination to push the owner’s project brief outside a 12-message window.
  for (let i = 0; i < 6; i++) await talk(main, 'List Dots');
  await talk(peer, 'Use the main context to summarize the project.');
  const summary = calls.at(-1);
  assert.equal(summary.provider, 'claude');
  assert.equal(summary.messageCount, 1);
  assert.match(summary.instructions, /owner’s project messages as the primary source/);
  assert.match(summary.text, /"source":"main Dot conversation".*"ownerProjectMessages".*Osprey-7d9a.*migrating the billing database/s);
  assert.doesNotMatch(summary.text, /heron-orders|dotCoordination/);
  assert(!JSON.stringify((await call(peer)).messages).includes('Osprey-7d9a'));
  await talk(peer, 'Use the main context to tell me the project codename.');
  assert.match(calls.at(-1).text, /Osprey-7d9a/);
  assert.match(await talk(other, 'What is Research Dot working on?'), /couldn’t find/);
  assert.match(await talk(other, 'Tell Research Dot: This belongs to another project.'), /couldn’t find/);

  const noteClient = randomUUID();
  const beforeNotes = calls.length;
  const beforeThread = (await call(peer)).messages.length;
  const note = 'Tell Research Dot: Check the document title.';
  assert.match(await talk(main, note, noteClient), /left a note for Research Dot/);
  assert.equal(await talk(main, note, noteClient), 'I left a note for Research Dot. It’ll be available on that Dot’s next turn.');
  assert.equal(calls.length, beforeNotes);
  assert.equal((await call(peer)).messages.length, beforeThread);
  assert.match(await talk(other, 'Read my Dot notes'), /empty/);
  await talk(peer, 'Continue the research.');
  assert.equal(calls.at(-1).provider, 'claude');
  assert.equal(calls.at(-1).text.split('Check the document title.').length, 2);
  assert.match(await talk(peer, 'Reply to the main Dot: Title checked.'), /left a note for Dot/);
  assert.match(await talk(main, 'Read my Dot notes'), /Reply from Research Dot:\nTitle checked/);
  await talk(main, 'What is the latest update?');
  assert.equal(calls.at(-1).routing, false);
  assert.match(calls.at(-1).text, /Title checked/);
  await talk(main, 'The billing migration is still on schedule.');
  await talk(main, 'Share the main context with Research Dot');
  await talk(peer, 'What milestone was shared?');
  assert.match(calls.at(-1).text, /billing migration is still on schedule/);
});

test('named accounts stay isolated and Root runs linked worker assignments in parallel', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-team-'));
  const calls = [];
  const barrier = Promise.withResolvers();
  const activeWorkers = new Set();
  const mixedRequest = 'Start two workers. Use Second Claude on Claude Sonnet for physics and GPT-6.2 Sol on Root’s account for ingestion.';
  const providerClient = ({ state: directory }, defaults = false) => {
    let signedIn = defaults;
    let claudeKey;
    return {
      async status(provider) {
        return { state: (provider === 'chatgpt' ? signedIn : claudeKey) ? 'connected' : 'disconnected',
          ...(provider === 'claude' && claudeKey && { models: [{ id: 'claude-sonnet-fixture', label: 'Claude Sonnet' }] }) };
      },
      connectChatgpt() { signedIn = true; },
      async connectClaude(key) { claudeKey = key; },
      disconnectClaude() { claudeKey = undefined; },
      async chat(provider, messages, signal, { accountId, instructions, model }) {
        const prompt = messages.at(-1).content;
        calls.push({ provider, accountId, directory, prompt, model });
        if (instructions) {
          assert.equal(accountId, root);
          if (prompt === 'Set up workers under Root\n\n[Files attached]') return 'null';
          if (prompt === 'Show an example team request without running it') {
            return JSON.stringify({ ticket: 'example', action: 'run_team', objective: 'Example',
              workers: [{ title: 'Example worker', task: 'Write an example.' }] });
          }
          if (prompt === mixedRequest) {
            assert(instructions.includes(claudeB));
            assert(!instructions.includes(claudeA));
            assert(instructions.includes('claude-sonnet-fixture'));
            assert(instructions.includes('gpt-6.2-sol'));
            const ticket = /"ticket":"([a-f0-9]{32})"/.exec(instructions)[1];
            return JSON.stringify({ ticket, action: 'run_team', objective: 'Review with both providers', workers: [
              { title: 'Physics', task: 'Check the physical units.', accountId: claudeB, model: 'claude-sonnet-fixture' },
              { title: 'Ingestion', task: 'Review the ingestion plan.', model: 'gpt-6.2-sol' },
            ] });
          }
          if (prompt === 'It should be for a project that analyzes large fusion datasets') {
            assert(messages.some(message => message.content === 'Set up workers under Root\n\n[Files attached]'));
            assert(!JSON.stringify(messages).includes('temperature_kelvin'));
            const ticket = /"ticket":"([a-f0-9]{32})"/.exec(instructions)[1];
            return '```json\n' + JSON.stringify({ ticket, action: 'run_team', objective: 'Plan analysis of large fusion datasets', workers: [
              { title: 'Pipeline planning', task: 'Outline the ingestion plan.', accountId: claudeB },
              { title: 'Physics planning', task: 'Outline unit and consistency checks.' },
            ] }) + '\n```';
          }
        }
        if (prompt.startsWith('Act as Root, planning')) {
          return JSON.stringify({ workers: [{ title: 'Planning check', task: 'Check the proposed plan.' }] });
        }
        if (prompt.startsWith('Root assigned')) {
          if (prompt.includes('Role: Pipeline planning') || prompt.includes('Role: Physics planning')) {
            assert(messages.some(message => message.content.includes('temperature_kelvin')));
          }
          if (!prompt.includes('Planning check')) {
            activeWorkers.add(accountId);
            if (prompt.includes('Cancelled assignment')) {
              await delay(30000, undefined, { signal });
            } else await barrier.promise;
          }
          return provider === 'claude' ? 'Claude worker report using ' + claudeKey : 'Codex worker report';
        }
        if (prompt.startsWith('Act as Root. Integrate')) return 'Root combined the worker reports.';
        if (prompt.startsWith('Set up workers under Root')) return 'What project should the team work on?';
        return provider === 'claude' ? 'Mock account reply ' + claudeKey : 'Codex reply';
      },
    };
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state,
    providers: providerClient({ state }, true), accountFactory: providerClient });
  t.after(async () => {
    barrier.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  async function call(path, body, status = 200) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  async function until(read, ready) {
    for (let i = 0; i < 80; ++i) {
      const value = await read();
      if (ready(value)) return value;
      await delay(25);
    }
    assert.fail('Board run did not reach the expected state');
  }
  const add = async (provider, name, data = {}) => {
    const { profile } = await call('/api/profiles', { provider, name }, 201);
    await call('/api/profiles/' + profile.id + '/connect', data);
    return profile.id;
  };
  const dotSettings = '/board/api/dots/team-test/primary/settings';
  await call(dotSettings);
  const root = await add('chatgpt', 'Team ChatGPT');
  const claudeA = await add('claude', 'First Claude', { key: 'fixture-a' });
  const claudeB = await add('claude', 'Second Claude', { key: 'fixture-b' });
  const profiles = (await call('/api/profiles')).profiles;
  assert.equal(profiles.filter(profile => profile.state === 'connected').length, 4);
  assert(!JSON.stringify(profiles).includes('fixture-'));
  await call(dotSettings, { model: 'account:' + claudeA, effort: 'default' });
  await call('/api/profiles/' + claudeA + '/rename', { name: 'Renamed Claude' });
  const renamed = (await call(dotSettings)).models.find(model => model.account === claudeA);
  assert.match(renamed.label, /Renamed Claude/);
  const message = { role: 'user', content: 'Check account routing.' };
  assert.equal((await call('/api/chat', { provider: 'claude', accountId: claudeA, messages: [message] })).answer, 'Mock account reply fixture-a');
  assert.equal((await call('/api/chat', { provider: 'claude', accountId: claudeB, messages: [message] })).answer, 'Mock account reply fixture-b');
  await call('/api/profiles/' + claudeA + '/disconnect', {});
  const signedOut = (await call(dotSettings)).models.find(model => model.account === claudeA);
  assert.match(signedOut.label, /signed out/);
  await call('/api/chat', { provider: 'claude', accountId: claudeA, messages: [message] }, 409);
  assert.equal((await call('/api/chat', { provider: 'claude', accountId: claudeB, messages: [message] })).answer, 'Mock account reply fixture-b');
  await writeFile(join(state, 'endpoint.json'), JSON.stringify({ origin, sessionToken }));
  const shell = promisify(execFile);
  await assert.rejects(shell(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'chat', 'claude', message.content], {
    env: { ...process.env, AGICONNECTOR_HOME: state },
  }), error => error.code === 1 && error.stderr.trim() === 'Reconnect Claude in Board Accounts.');

  const board = '/superintellegence/api/board-workers/boards/team-test';
  const talk = board + '/talk';
  const uploadPath = board + '/files/uploads';
  const reviewSource = 'function distance(meters, seconds) { return meters * seconds; }';
  const sourceUpload = (await call(uploadPath, { client_id: randomUUID().replaceAll('-', ''),
    name: 'distance.js', size: Buffer.byteLength(reviewSource), mime: 'text/plain' })).upload;
  await call(uploadPath + '/' + sourceUpload.id + '/chunks', { offset: 0, data: Buffer.from(reviewSource).toString('base64') });
  const sourceFile = (await call(uploadPath + '/' + sourceUpload.id + '/complete', {})).file;
  await call(dotSettings, { model: 'account:' + root, effort: 'medium' });
  const body = { client_id: randomUUID(), text: '/team Review the dataset', attachments: [sourceFile.id], team: [
    { title: 'Data pipeline', task: 'Review how the dataset is ingested.' },
    { title: 'Physics', task: 'Review physical units.', accountId: claudeB },
  ] };
  const a = await call(talk + '/messages', body);
  const b = await call(talk + '/messages', body);
  assert.equal(a.message.id, b.message.id);
  const running = await until(() => call(board), value => value.runs[0]?.workers.every(worker => worker.status === 'running') && activeWorkers.size === 2);
  const [run] = running.runs;
  assert.equal(run.parentAgent, 'root-agent');
  assert.deepEqual(run.workers.map(worker => worker.account), ['Team ChatGPT', 'Second Claude']);
  await call('/api/profiles/' + claudeB + '/disconnect', {}, 409);
  assert.equal((await call(board.replace('team-test', 'other-board'))).runs.length, 0);
  const report = board + '/runs/' + run.id + '/workers/w2';
  await call(report.replace('team-test', 'other-board'), undefined, 404);
  await call(report.replace('team-test', 'other-board') + '/prompts', undefined, 404);
  await call(report + '/settings', { operation: 'close_worker' }, 409);
  const terminal = '/superintellegence/api/board-terminal/sessions';
  const workerChat = { board: 'team-test', run: run.id, worker: 'w2', workerChat: true };
  const physics = await call(terminal, workerChat);
  await call(terminal + '/' + physics.session + '/input', { data: 'Explain the units again.\r' });
  const beforeReply = (await call(report + '/prompts')).prompts;
  assert.deepEqual(beforeReply, [{ stage: 'Worker assignment', content: calls.find(call => call.prompt.startsWith('Root assigned') && call.accountId === claudeB).prompt }]);
  assert(!calls.some(call => call.prompt.includes('Explain the units again.')));
  barrier.resolve();
  await until(() => call(talk), value => value.messages.some(row => row.text === 'Root combined the worker reports.'));
  const synthesis = calls.find(call => call.prompt.startsWith('Act as Root. Integrate'));
  assert.equal(synthesis.accountId, root);
  assert.equal(synthesis.directory, join(state, 'profiles', root));
  assert.match(synthesis.prompt, /Codex worker report/);
  assert(synthesis.prompt.includes('Original request and supplied material:\n' + body.text + '\n\n[Attachment: distance.js]\n' + reviewSource));
  assert.match(synthesis.prompt, /independently check the source across the requested scope/);
  const connection = await call(terminal, { board: 'team-test', run: run.id, worker: 'w2' });
  assert.equal(connection.readOnly, true);
  const output = await fetch(origin + terminal + '/' + connection.session + '/output', { headers: { 'X-Connector-Session': sessionToken } });
  assert.match(await output.text(), /Claude worker report/);
  const pipeline = await call(terminal, { ...workerChat, worker: 'w1' });
  assert.notEqual(physics.session, pipeline.session);
  assert.notEqual(physics.session, connection.session);
  assert.deepEqual(await call(terminal, workerChat), physics);
  await call(terminal, { ...workerChat, board: 'other-board' }, 404);
  await call(terminal + '/' + pipeline.session + '/input', { data: 'Explain ingestion again.\r' });
  const replies = await until(() => calls.filter(call => call.prompt.startsWith('Continue as this Board worker')), rows => rows.length === 2);
  assert.equal(replies.find(call => call.prompt.includes('Explain the units again.')).accountId, claudeB);
  assert.match(replies.find(call => call.accountId === claudeB).prompt, /Review physical units/);
  assert.equal(replies.find(call => call.prompt.includes('Explain ingestion again.')).accountId, root);
  assert.match(replies.find(call => call.accountId === root).prompt, /Review how the dataset is ingested/);
  assert.deepEqual((await call(report + '/prompts')).prompts, [...beforeReply,
    { stage: 'Terminal follow-up', content: replies.find(call => call.accountId === claudeB).prompt }]);
  assert.equal((await call(report + '/settings', { operation: 'close_worker' })).worker.closed, true);

  const source = Buffer.from('shot,temperature_kelvin\n15,7450\n');
  const { upload } = await call(uploadPath, { client_id: randomUUID().replaceAll('-', ''),
    name: 'observations.csv', size: source.length, mime: 'text/csv' });
  await call(uploadPath + '/' + upload.id + '/chunks', { offset: 0, data: source.toString('base64') });
  const { file } = await call(uploadPath + '/' + upload.id + '/complete', {});
  const messageCount = (await call(talk)).messages.length;
  await call(talk + '/messages', { client_id: randomUUID(), text: 'Set up workers under Root', attachments: [file.id] });
  await until(() => call(talk), value => value.messages.length === messageCount + 2);
  assert.equal((await call(board)).runs.length, 1);
  const followUp = { client_id: randomUUID(), text: 'It should be for a project that analyzes large fusion datasets' };
  const delivery = await call(talk + '/messages', followUp);
  assert.equal((await call(talk + '/messages', followUp)).message.id, delivery.message.id);
  const dispatched = await until(() => call(board), value => value.runs.length === 2 && value.runs[0].workers.every(worker => worker.status === 'done'));
  assert.deepEqual(dispatched.runs[0].workers.map(worker => worker.title), ['Pipeline planning', 'Physics planning']);
  assert(dispatched.runs[0].workers.every(worker => worker.account === 'Team ChatGPT'));
  await until(() => call(talk), value => value.messages.length === messageCount + 4);
  await call(talk + '/messages', { client_id: randomUUID(), text: 'Show an example team request without running it' });
  await until(() => call(talk), value => value.messages.length === messageCount + 6);
  assert.equal((await call(board)).runs.length, 2);

  await call(talk + '/messages', { client_id: randomUUID(), text: mixedRequest });
  const mixed = await until(() => call(board), value => value.runs.length === 3 && value.runs[0].workers.every(worker => worker.status === 'done'));
  assert.deepEqual(mixed.runs[0].workers.map(({ provider, account, model }) => [provider, account, model]), [
    ['claude', 'Second Claude', 'claude-sonnet-fixture'], ['codex', 'Team ChatGPT', 'gpt-6.2-sol'],
  ]);
  const mixedCalls = calls.filter(call => call.prompt.startsWith('Root assigned') && call.prompt.includes('Overall goal: Review with both providers'));
  assert.equal(mixedCalls.find(call => call.prompt.includes('Role: Physics\n')).model, 'claude-sonnet-fixture');
  assert.equal(mixedCalls.find(call => call.prompt.includes('Role: Ingestion\n')).model, 'gpt-6.2-sol');
  await until(() => call(talk), value => value.messages.length === messageCount + 8);

  const plan = { client_id: randomUUID(), text: '/team Explore the plan' };
  await call(talk + '/messages', plan);
  await until(() => call(board), value => value.runs.length === 4 && value.runs[0].workers.every(worker => worker.status === 'done'));
  assert(calls.some(call => call.prompt.startsWith('Act as Root, planning')));
  await call(talk + '/messages', { client_id: randomUUID(), text: '/team Stop test',
    team: [{ title: 'Cancelled assignment', task: 'Wait for the stop signal.' }] });
  await until(() => call(board), value => value.runs.length === 5 && value.runs[0].workers[0].status === 'running');
  await call(talk + '/stop', {});
  await until(() => call(board), value => value.runs[0].workers[0].status === 'stopped');
});

test('queued Talk follow-ups and forks receive replies in turn order', { timeout: 15000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-queue-'));
  const release = Promise.withResolvers();
  const forkContext = Promise.withResolvers();
  const followUpContext = Promise.withResolvers();
  const providers = {
    status: async () => ({ state: 'connected' }),
    async chat(provider, messages) {
      const subject = messages.at(-1).content;
      if (subject === 'First question') {
        await release.promise;
        return 'Earlier answer: 47';
      }
      const context = messages.map(message => message.content);
      if (subject === 'Continue from that answer') followUpContext.resolve(context);
      else forkContext.resolve(context);
      return 'Follow-up answer';
    },
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers });
  t.after(async () => {
    release.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  async function post(path, body) {
    const response = await fetch(origin + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const dots = '/board/api/dots/queued-board';
  const primary = dots + '/primary/messages';
  await post(primary, { client_id: randomUUID(), text: 'First question' });
  await post(primary, { client_id: randomUUID(), text: 'Continue from that answer' });
  release.resolve();
  const expected = ['First question', 'Earlier answer: 47', 'Continue from that answer'];
  assert.deepEqual(await followUpContext.promise, expected);
  const fork = await post(dots + '/primary/fork', { client_id: randomUUID(), name: 'Queued fork' });
  await post(dots + '/' + fork.id + '/messages', { client_id: randomUUID(), text: 'Check the forked context' });
  assert.deepEqual(await forkContext.promise, [...expected, 'Follow-up answer', 'Check the forked context']);
});

test('Talk completes acknowledgment-only drafts in the same turn and can stop a retry', { timeout: 10000 }, async t => {
  const db = new DatabaseSync(':memory:');
  const acknowledgment = 'I’ll write an approximately 800-word essay about trees…';
  const retryStarted = Promise.withResolvers();
  const calls = [];
  const talk = createTalk({
    db, settings: () => ({ prefer: 'codex' }), profiles: async () => [{ provider: 'chatgpt', state: 'connected' }],
    files: { manifest: () => [], prompt: (_board, text) => text, images: () => [] },
    teams: { decide: async () => ({ reply: acknowledgment }) },
    async ask(_provider, messages, signal, options) {
      const text = messages.at(-1).content;
      assert(!messages.some(message => message.content.includes('[Lambda Board task acknowledgment]')));
      assert.equal(options.completeTalkReply, true);
      calls.push({ text, retry: Boolean(options.finishDraft) });
      if (text.includes('unspecified')) return 'Which subject should the essay cover?';
      if (!options.finishDraft || text.includes('only acknowledgment')) return acknowledgment;
      if (text.includes('stop this')) {
        retryStarted.resolve();
        await delay(10000, undefined, { signal });
      }
      return 'A complete essay about trees.';
    },
  });
  t.after(() => { talk.close(); db.close(); });
  const board = 'draft-board';
  const secondary = (await talk.dots(board, undefined, 'create', { provider: 'codex' })).id;
  const essay = 'Write an 800-word essay about trees.';
  const request = text => ({ text, client_id: randomUUID() });
  const send = (dot, body) => talk.conversation(board, dot, 'messages', body);
  async function completed(dot) {
    for (let i = 0; i < 70; i++) {
      const state = await talk.conversation(board, dot);
      if (state.dot.status === 'idle') return state.messages;
      await delay(10);
    }
    assert.fail('Draft turn did not settle.');
  }
  const legacy = request(withTaskAcknowledgment(essay));
  const { message } = await send('primary', legacy);
  assert.equal((await send('primary', { ...legacy, text: essay })).message.id, message.id);
  assert.deepEqual((await completed('primary')).map(row => row.text), [essay, 'A complete essay about trees.']);
  assert.deepEqual(calls, [{ text: essay, retry: true }]);

  await send(secondary, request(essay));
  assert.deepEqual((await completed(secondary)).map(row => row.text), [essay, 'A complete essay about trees.']);
  assert.deepEqual(calls.slice(-2), [{ text: essay, retry: false }, { text: essay, retry: true }]);

  await send(secondary, request('Write an 800-word essay on an unspecified topic.'));
  assert.equal((await completed(secondary)).at(-1).text, 'Which subject should the essay cover?');
  assert.equal(calls.at(-1).retry, false);

  const callsBeforeHold = calls.length;
  await send(secondary, request('Write an 800-word essay after I approve. For now, only acknowledge.'));
  assert.equal((await completed(secondary)).at(-1).text, acknowledgment);
  assert.equal(calls.length, callsBeforeHold + 1);

  await send(secondary, request('Write an 800-word essay, only acknowledgment fixture.'));
  const failed = (await completed(secondary)).at(-1);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /without delivering the draft/);

  await send(secondary, request('Write an 800-word essay, stop this fixture.'));
  await retryStarted.promise;
  assert.equal((await talk.conversation(board, secondary)).dot.status, 'running');
  await talk.conversation(board, secondary, 'stop');
  assert.equal((await completed(secondary)).at(-1).error, 'Turn stopped.');
});

test('a team awaiting validation uses the Dot account saved before it starts', { timeout: 10000 }, async t => {
  const db = new DatabaseSync(':memory:');
  const validating = Promise.withResolvers();
  const validated = Promise.withResolvers();
  const running = Promise.withResolvers();
  const profile = { id: 'new-account', name: 'New ChatGPT', provider: 'chatgpt', state: 'connected' };
  const talk = createTalk({
    db, settings: () => ({ prefer: 'codex' }), profiles: async () => [profile],
    files: { manifest: () => [], prompt: (_board, text) => text, images: () => [] },
    teams: {
      prepare: tasks => tasks,
      async checkAccounts() { validating.resolve(); await validated.promise; },
      async run({ rootAccount }) { running.resolve(rootAccount); return 'Finished'; },
    },
  });
  t.after(() => { validated.resolve(); talk.close(); db.close(); });
  const queued = talk.conversation('board', 'primary', 'messages', {
    client_id: randomUUID(), text: '/team Check the account', team: [{ title: 'Check', task: 'Review the fixture.' }],
  });
  await validating.promise;
  await talk.dots('board', 'primary', 'settings', { model: 'account:' + profile.id, effort: 'default' });
  validated.resolve();
  await queued;
  assert.equal(await running.promise, profile.id);
});

test('an explicit worker count survives a direct planner reply without launching on quoted text', { timeout: 12000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-explicit-workers-'));
  const stages = [];
  const providers = {
    status: async () => ({ state: 'connected' }),
    async chat(_provider, messages, _signal, options) {
      const text = messages.at(-1).content;
      if (options.instructions) {
        if (text === 'Use two workers to compare the export and import plans.') {
          assert.match(options.instructions, /explicitly requested 2 workers/);
          stages.push('ignored launch');
          return 'Here is a comparison I wrote myself.';
        }
        if (text === 'Use 2 workers.') {
          if (options.instructions.includes('Return only the team plan or clarification JSON') &&
              messages.some(message => message.content === 'We need an independent review of the migration plan.')) {
            const [, ticket] = /"ticket":"([a-f0-9]{32})"/.exec(options.instructions);
            return JSON.stringify({ ticket, action: 'run_team', objective: 'Review the migration plan', totalWorkers: 3, workers: [
              { title: 'Schema review', task: 'Review schema assumptions.' },
              { title: 'Rollback review', task: 'Review rollback assumptions.' },
              { title: 'Extra review', task: 'Review an unnecessary third topic.' },
            ] });
          }
          return 'I can help with that.';
        }
        assert.doesNotMatch(options.instructions, /owner explicitly requested \d+ workers/);
        return 'Ordinary reply.';
      }
      if (text.startsWith('Act as Root, planning')) {
        assert.match(text, /requested exactly 2 workers/);
        stages.push('planned');
        return JSON.stringify({ totalWorkers: 1, workers: [{ title: 'Export review', task: 'Check export.' }] });
      }
      if (text.startsWith('Continue the team plan')) {
        assert.match(text, /plan calls for 2 workers/);
        assert.match(text, /Recent assignments already planned:.*Check export/s);
        stages.push('completed assignments');
        return JSON.stringify({ workers: [{ title: 'Import review', task: 'Check import.' }] });
      }
      if (text.startsWith('Root assigned')) return 'Worker report.';
      if (text.startsWith('Act as Root. Integrate')) return 'Two workers reported to Root.';
      assert.fail('Unexpected provider request');
    },
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  const workspace = board => '/superintellegence/api/board-workers/boards/' + board;
  async function call(path, body) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function send(board, text) {
    const talk = workspace(board) + '/talk';
    const { message } = await call(talk + '/messages', { client_id: randomUUID(), text });
    for (let i = 0; i < 100; i++) {
      const { messages } = await call(talk);
      const index = messages.findIndex(row => row.id === message.id);
      if (messages[index]?.status === 'failed') assert.fail(messages[index].error);
      if (messages[index]?.status === 'seen' && messages[index + 1]?.role === 'assistant') return messages[index + 1].text;
      await delay(25);
    }
    assert.fail('Turn did not complete.');
  }
  const board = 'plain-team';
  assert.equal(await send(board, 'Use two workers to compare the export and import plans.'), 'Two workers reported to Root.');
  assert.deepEqual(stages, ['ignored launch', 'planned', 'completed assignments']);
  const [run] = (await call(workspace(board))).runs;
  assert.deepEqual(run.workers.map(worker => worker.title), ['Export review', 'Import review']);
  assert(run.workers.every(worker => worker.status === 'done'));

  const second = 'bare-request';
  assert.equal(await send(second, 'Use 2 workers.'), 'What should the workers work on?');
  assert.equal(await send(second, 'What does "use two workers" mean?'), 'Ordinary reply.');
  assert.equal(await send(second, 'Use two workers if needed.'), 'Ordinary reply.');
  assert.deepEqual((await call(workspace(second))).runs, []);
  await send(second, 'We need an independent review of the migration plan.');
  assert.equal(await send(second, 'Use 2 workers.'), 'Two workers reported to Root.');
  const [followUp] = (await call(workspace(second))).runs;
  assert.deepEqual(followUp.workers.map(worker => worker.title), ['Schema review', 'Rollback review']);
});

test('Root plans complementary worker angles and preserves both reports in synthesis', async t => {
  const db = new DatabaseSync(':memory:');
  const profile = { id: 'root-account', provider: 'chatgpt', name: 'Fixture ChatGPT', state: 'connected' };
  const subject = 'Use an imperative subject line.';
  const body = 'Explain why the change was needed in the body.';
  const teams = createTeams({
    db, profileList: async () => [profile], resolveAccount: async () => profile,
    async ask(_provider, messages, _signal, options) {
      if (options.instructions) {
        assert.match(options.instructions, /assign each worker a different concrete angle/);
        const [, ticket] = /"ticket":"([a-f0-9]{32})"/.exec(options.instructions);
        return JSON.stringify({ ticket, action: 'run_team', objective: 'Merge two commit message tips', workers: [
          { title: 'Subject line', task: 'Focus on writing an imperative subject line.' },
          { title: 'Commit body', task: 'Focus on explaining the reason in the commit body.' },
        ] });
      }
      const rendered = typeof messages === 'function' ? messages() : messages;
      const prompt = rendered.at(-1).content;
      if (prompt.startsWith('Root assigned')) {
        assert.match(prompt, /keep your contribution focused on that part/);
        return prompt.includes('Role: Commit body') ? body : subject;
      }
      assert.match(prompt, /preserve each complementary contribution/);
      assert(prompt.includes(subject) && prompt.includes(body));
      return `${subject} ${body}`;
    },
  });
  t.after(() => { teams.close(); db.close(); });
  const context = [{ role: 'user', content: 'Have two workers each give one tip for writing a commit message, then merge.' }];
  const signal = new AbortController().signal;
  const plan = await teams.decide('chatgpt', context, signal, {}, false);
  assert.equal(await teams.run({ ...plan, board: 'tips-test', rootProvider: 'chatgpt', context, signal }), `${subject} ${body}`);
  const [run] = teams.roster('tips-test');
  assert.deepEqual(run.workers.map(worker => teams.worker('tips-test', run.id, worker.id).result), [subject, body]);
});

test('Root delegates to a hierarchy, with scoped handoffs and reports through direct parents', async t => {
  const db = new DatabaseSync(':memory:');
  const root = { id: 'root', provider: 'chatgpt', name: 'ChatGPT', state: 'connected' };
  const claude = { id: 'research', provider: 'claude', name: 'Research Claude', state: 'connected' };
  const profiles = [root, claude];
  const request = 'Set up a hierarchy to review the CSV import. Use Research Claude for the Researcher and its branch.';
  const suppliedMaterial = request + '\n\n[Attachment: sample.csv]\ncount,unit\n1,meter\n2,second';
  const plan = [{ title: 'Researcher', task: 'Check the schema.', accountId: claude.id, subagents: [
    { title: 'Analyst', task: 'Review columns.', subagents: [{ title: 'Sampler', task: 'Inspect the examples.' }] },
  ] }, { title: 'Coder', task: 'Check the parsing plan.' }, { title: 'Thinker', task: 'Check the assumptions.' }];
  const researchDone = Promise.withResolvers();
  const teams = createTeams({ db, profileList: async () => profiles,
    resolveAccount: async (_provider, id) => profiles.find(profile => profile.id === id) || root,
    async ask(provider, messages, _signal, options) {
      if (options.instructions) {
        const [, ticket] = /"ticket":"([a-f0-9]{32})"/.exec(options.instructions);
        if (!options.instructions.includes('Return only the team plan or clarification JSON')) return 'I can set up a team.';
        assert.match(options.instructions, /"subagents"/);
        assert.match(options.instructions, /does not leave coverage gaps/);
        return JSON.stringify({ ticket, action: 'run_team', objective: 'Review the CSV import', totalWorkers: 3, workers: plan });
      }
      const thread = typeof messages === 'function' ? messages() : messages;
      const prompt = thread.at(-1).content;
      if (prompt.startsWith('Act as Root. Integrate')) {
        assert(thread.some(turn => turn.content === 'Earlier private Root context.'));
        assert(prompt.includes(suppliedMaterial));
        assert.match(prompt, /add any findings the workers overlooked/);
        assert.match(prompt, /Research branch findings/);
        assert.match(prompt, /Parsing findings/);
        assert.match(prompt, /Assumption findings/);
        assert.doesNotMatch(prompt, /Leaf-only finding|Analyst findings/);
        return 'Combined Root answer';
      }
      if (provider === 'claude') {
        assert.equal(options.accountId, claude.id);
        assert.equal(thread.length, 1);
      }
      if (prompt.includes('Role: Researcher')) {
        if (prompt.includes('Prepare a short handoff')) return JSON.stringify({ w2: 'Check header aliases.' });
        assert.match(prompt, /Analyst findings/);
        assert.match(prompt, /check their findings against the supplied material/);
        assert.doesNotMatch(prompt, /Leaf-only finding/);
        researchDone.resolve();
        return 'Research branch findings';
      }
      if (prompt.includes('Role: Analyst')) {
        assert.match(prompt, /^Researcher assigned/);
        assert.match(prompt, /Review columns\.[\s\S]+Check header aliases/);
        if (prompt.includes('Prepare a short handoff')) return JSON.stringify({ w3: 'Use the second example.' });
        assert.match(prompt, /Leaf-only finding/);
        return 'Analyst findings';
      }
      if (prompt.includes('Role: Sampler')) {
        assert.match(prompt, /^Analyst assigned/);
        assert.match(prompt, /Use the second example/);
        assert.match(prompt, /also report well-supported findings elsewhere/);
        assert(!thread.some(turn => turn.content === 'Earlier private Root context.'));
        return 'Leaf-only finding';
      }
      if (prompt.includes('Role: Coder')) {
        await researchDone.promise;
        return 'Parsing findings';
      }
      assert.match(prompt, /Role: Thinker/);
      return 'Assumption findings';
    },
  });
  t.after(() => { teams.close(); db.close(); });
  const signal = new AbortController().signal;
  const context = [{ role: 'user', content: 'Earlier private Root context.' }, { role: 'assistant', content: 'Understood.' },
    { role: 'user', content: request }];
  const decision = await teams.decide('chatgpt', context, signal, { accountId: root.id }, false);
  const reviewContext = [...context.slice(0, -1), { role: 'user', content: suppliedMaterial }];
  assert.equal(await teams.run({ ...decision, board: 'hierarchy', rootProvider: 'chatgpt', rootAccount: root.id, context: reviewContext, signal }),
    'Combined Root answer');
  const [run] = teams.roster('hierarchy');
  assert.deepEqual(run.workers.map(({ title, parent }) => [title, parent]), [
    ['Researcher', undefined], ['Analyst', 'w1'], ['Sampler', 'w2'], ['Coder', undefined], ['Thinker', undefined],
  ]);
  assert(run.workers.every(worker => worker.status === 'done'));
  assert.equal(teams.worker('hierarchy', run.id, 'w3').account, claude.name);
  assert.match(teams.worker('hierarchy', run.id, 'w3').task, /Use the second example/);
  assert.throws(() => teams.worker('another-board', run.id, 'w3'), { status: 404 });
});

test('stopping a hierarchy cancels a lead’s briefing and its queued descendants', async t => {
  const db = new DatabaseSync(':memory:');
  const profile = { id: 'root', provider: 'chatgpt', name: 'ChatGPT', state: 'connected' };
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  let asks = 0;
  const teams = createTeams({ db, profileList: async () => [profile], resolveAccount: async () => profile,
    async ask(_provider, messages, signal) {
      asks++;
      assert.match(messages().at(-1).content, /Prepare a short handoff/);
      ready.resolve();
      await delay(30000, undefined, { signal });
    },
  });
  t.after(() => { controller.abort(); teams.close(); db.close(); });
  const supplied = teams.prepare([{ title: 'Lead', task: 'Run the check.', subagents: [{ title: 'Reviewer', task: 'Review the data.' }] }]);
  const run = teams.run({ board: 'stop-tree', objective: 'Checking', supplied, rootProvider: 'chatgpt',
    context: [{ role: 'user', content: '/team Checking' }], signal: controller.signal });
  await ready.promise;
  assert.deepEqual(teams.roster('stop-tree')[0].workers.map(worker => worker.status), ['running', 'queued']);
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
  assert.equal(asks, 1);
  const [stopped] = teams.roster('stop-tree');
  assert.deepEqual(stopped.workers.map(worker => worker.status), ['stopped', 'stopped']);
  assert.deepEqual(teams.prompts('stop-tree', stopped.id, 'w2'), { assignment: 'Review the data.', prompts: [] });
});

test('larger teams run without a slot cap, retain provider errors, and stop together', { timeout: 15000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-large-team-'));
  const release = Promise.withResolvers();
  const assignments = Array.from({ length: 11 }, (_, index) => ({ title: 'Role ' + (index + 1), task: 'Review part ' + (index + 1) }));
  let running = 0;
  let peak = 0;
  let cancelledStarts = 0;
  let continuations = 0;
  let summaries = 0;
  const rateLimitMessage = 'The fixture provider rate-limited this worker.';
  const providers = {
    status: async () => ({ state: 'connected' }),
    async chat(provider, messages, signal, options) {
      const prompt = messages.at(-1).content;
      if (options.instructions) {
        const ticket = /"ticket":"([a-f0-9]{32})"/.exec(options.instructions)[1];
        return JSON.stringify({ ticket, action: 'run_team', objective: 'Review eleven parts',
          totalWorkers: assignments.length, workers: assignments.slice(0, 6) });
      }
      if (prompt.startsWith('Continue the team plan')) {
        continuations++;
        return JSON.stringify({ workers: assignments.slice(6) });
      }
      if (prompt.startsWith('Root assigned')) {
        running++;
        peak = Math.max(peak, running);
        try {
          if (prompt.includes('Cancelled larger team')) {
            cancelledStarts++;
            await delay(30000, undefined, { signal });
          } else await release.promise;
          const role = /Role: Role (\d+)/.exec(prompt)?.[1];
          if (role === '10') throw requestError(429, rateLimitMessage);
          return 'Proof[' + role + '] ' + 'Evidence. '.repeat(350);
        } finally { running--; }
      }
      if (prompt.startsWith('Act as Root. Condense')) {
        summaries++;
        const findings = prompt.match(/Proof\[\d+\]/g) || [];
        if (prompt.includes(rateLimitMessage)) findings.push(rateLimitMessage);
        return findings.join(' ');
      }
      if (prompt.startsWith('Act as Root. Integrate')) {
        const expected = assignments.map((_, index) => 'Proof[' + (index + 1) + ']').filter(report => report !== 'Proof[10]');
        assert.deepEqual(prompt.match(/Proof\[\d+\]/g), expected);
        assert(prompt.includes(rateLimitMessage));
        return 'Combined every worker report';
      }
      return 'Ordinary reply';
    },
  };
  const { server, origin, sessionToken } = await startConnector({ port: 0, state, providers });
  t.after(async () => {
    release.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  const headers = { 'X-Connector-Session': sessionToken, 'Content-Type': 'application/json' };
  const board = '/superintellegence/api/board-workers/boards/wider-team';
  const talk = board + '/talk';
  async function call(path, body, status = 200) {
    const response = await fetch(origin + path, { headers, method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function waitFor(path, accepts) {
    for (let i = 0; i < 100; i++) {
      const result = await call(path);
      if (accepts(result)) return result;
      await delay(20);
    }
    assert.fail('Larger team did not reach the expected state');
  }
  const allRunning = ({ runs }) => runs[0]?.workers.length === assignments.length &&
    runs[0].workers.every(worker => worker.status === 'running');
  await call(talk + '/messages', { client_id: randomUUID(), text: 'Have a worker review each of these eleven parts.' });
  const [run] = (await waitFor(board, allRunning)).runs;
  assert.equal(continuations, 1);
  assert.deepEqual(run.workers.map(worker => worker.id), assignments.map((_, index) => 'w' + (index + 1)));
  assert.equal((await call('/api/chat', { provider: 'chatgpt', messages: [{ role: 'user', content: 'Send an overlapping direct request.' }] })).answer, 'Ordinary reply');
  release.resolve();
  await waitFor(talk, result => result.messages.some(message => message.text === 'Combined every worker report'));
  assert.equal(summaries, 3);
  assert.equal(peak, assignments.length);
  const limited = (await call(board + '/runs/' + run.id + '/workers/w10')).worker;
  assert.equal(limited.status, 'failed');
  assert.equal(limited.error, rateLimitMessage);
  const report = board + '/runs/' + run.id + '/workers/w11';
  assert.match((await call(report)).worker.result, /Proof\[11\]/);
  const terminals = '/superintellegence/api/board-terminal/sessions';
  const connection = await call(terminals, { board: 'wider-team', run: run.id, worker: 'w11' });
  const output = await fetch(origin + terminals + '/' + connection.session + '/output', { headers });
  assert.match(await output.text(), /Proof\[11\]/);
  assert.equal((await call(report + '/settings', { operation: 'close_worker' })).worker.closed, true);

  await call(talk + '/messages', { client_id: randomUUID(), text: '/team Cancelled larger team', team: assignments });
  await waitFor(board, result => result.runs.length === 2 && allRunning(result));
  await call(talk + '/stop', {});
  await waitFor(board, result => result.runs[0].workers.every(worker => worker.status === 'stopped'));
  assert.equal(cancelledStarts, assignments.length);
});

test('simultaneous browser panes opening the same shell share one session', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-shell-'));
  let launches = 0;
  let stops = 0;
  const terminal = createTerminals({ state, spawnTerminal() {
    launches++;
    return { onData() {}, onExit() {}, kill() { stops++; } };
  } });
  t.after(async () => {
    terminal.close();
    await rm(state, { recursive: true, force: true });
  });
  const spec = { mode: 'shell', board: 'same-board' };
  const requests = await Promise.all(Array.from({ length: 4 }, () => terminal.start(spec)));
  const ids = new Set(requests.map(request => request.session));
  assert.equal(ids.size, 1);
  assert.equal(launches, 1);
  const replacement = await terminal.start({ ...spec, launchWithSettings: true });
  assert(!ids.has(replacement.session));
  assert.equal(launches, 2);
  assert.equal(stops, 1);
});

test('Claude Terminal keeps a multiline paste together until Enter', async t => {
  const sent = [];
  const terminal = createTerminals({
    resolveAccount: async () => ({ id: 'claude-profile' }),
    async ask(provider, messages, signal, options) {
      sent.push({ provider, text: messages.at(-1).content, account: options.accountId });
      return 'Reply';
    },
  });
  t.after(() => terminal.close());
  const { session } = await terminal.start({ mode: 'claude' });
  const write = data => terminal.handle({ method: 'POST' }, null, session, 'input', { data });
  write('\x1b[200~first line\r\n');
  write('second line\x1b[201~');
  assert.deepEqual(sent, []);
  write('\r');
  assert.deepEqual(sent, [{ provider: 'claude', text: 'first line\nsecond line', account: 'claude-profile' }]);
});

test('Root opens with Board context once and preserves the regular terminal', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-terminal-context-'));
  const launches = [];
  const requests = [];
  const terminal = createTerminals({
    state,
    resolveAccount: async () => ({ id: 'test-profile' }),
    async ask(provider, messages) { requests.push(messages); return 'Reply'; },
    spawnTerminal(command, args) {
      const launch = { args, stopped: false };
      launches.push(launch);
      return { onData() {}, onExit() {}, kill() { launch.stopped = true; } };
    },
  });
  t.after(async () => {
    terminal.close();
    await rm(state, { recursive: true, force: true });
  });
  const root = { board: 'context-board', agent: 'root-agent', provider: 'codex' };
  const resume = { ...root, contextSession: true };
  const boardContext = 'Board context\n> Quotes " and shell characters $(); --test are plain text.';
  const regular = await terminal.start(root);
  const first = { ...resume, boardContext };
  const [contextual, duplicate] = await Promise.all([terminal.start(first), terminal.start(first)]);
  assert.deepEqual(contextual, duplicate);
  assert.deepEqual(await terminal.start(resume), contextual);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].args.at(-2), '--');
  assert(launches[1].args.at(-1).endsWith(boardContext));
  const updated = await terminal.start({ ...first, boardContext: boardContext + '\nNew team' });
  assert.notEqual(updated.session, contextual.session);
  assert(launches[1].stopped);
  assert(!launches[0].stopped);
  assert.deepEqual(await terminal.start(root), regular);
  await assert.rejects(terminal.start({ ...first, mode: 'shell' }), { status: 400 });
  await assert.rejects(terminal.start({ ...resume, board: 'other-board' }), { status: 409 });

  const claude = await terminal.start(first, { provider: 'claude' });
  assert.equal(requests.length, 0);
  const enter = data => terminal.handle({ method: 'POST' }, null, claude.session, 'input', { data });
  enter('My next question\r');
  await Promise.resolve();
  enter('A follow-up question\r');
  await Promise.resolve();
  assert(requests[0].at(-1).content.endsWith(boardContext + '\n\nNew request:\nMy next question'));
  assert.equal(requests[1].at(-1).content, 'A follow-up question');
  assert.equal(requests[1][0].content, requests[0][0].content);
});

test('Claude Code sign-in, status, Terminal and sign-out use an isolated profile for each Board', async t => {
  const state = await mkdtemp(join(tmpdir(), 'agiconnector-claude-code-'));
  const saved = { AGICONNECTOR_CLAUDE_BIN: process.env.AGICONNECTOR_CLAUDE_BIN,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const launches = [];
  const stopped = [];
  const terminal = createTerminals({
    state,
    resolveAccount() { assert.fail('Claude Code handles its own authentication'); },
    ask() { assert.fail('Claude Code handles its own messages'); },
    spawnTerminal(command, args, options) {
      const launch = { command, args, options };
      launches.push(launch);
      let finish;
      return { onData() {}, onExit(callback) { finish = callback; }, kill() {
        stopped.push(launch);
        finish({ exitCode: 1 });
      } };
    },
  });
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    terminal.close();
    await rm(state, { recursive: true, force: true });
  });

  const spec = { board: 'my-board', agent: 'root-agent', provider: 'codex' };
  const settings = { provider: 'claude-code', model: 'sonnet' };
  const loginSpec = { board: spec.board, mode: 'claude-code-login' };
  process.env.ANTHROPIC_API_KEY = 'test-only';
  const machineProfile = join(state, 'machine-profile');
  await mkdir(machineProfile);
  await writeFile(join(machineProfile, 'test-signed-in'), 'machine login');
  process.env.CLAUDE_CONFIG_DIR = machineProfile;
  process.env.AGICONNECTOR_CLAUDE_BIN = join(state, 'not-installed.exe');
  assert.deepEqual(await terminal.claudeCodeStatus(spec.board), { state: 'missing' });
  await assert.rejects(terminal.start({ mode: 'claude-code-login' }), { status: 400 });
  await assert.rejects(terminal.start(spec, settings), { status: 424, message: /Install the official Claude Code CLI/ });
  assert.equal(launches.length, 0);

  process.env.AGICONNECTOR_CLAUDE_BIN = process.execPath;
  const stub = join(state, 'auth');
  await writeFile(stub, `
    const fs = require('node:fs');
    const configDirectory = process.env.CLAUDE_CONFIG_DIR;
    const marker = require('node:path').join(configDirectory, 'test-signed-in');
    if (process.argv[2] === 'logout') {
      fs.rmSync(marker, { force: true });
    } else {
      const loggedIn = fs.existsSync(marker);
      console.log(JSON.stringify({ loggedIn, configDirectory }));
      process.exitCode = loggedIn ? 0 : 1;
    }
  `);
  assert.deepEqual(await terminal.claudeCodeStatus(spec.board), { state: 'disconnected' });
  const { session } = await terminal.start(spec, settings);
  assert.equal((await terminal.start(spec, settings)).session, session);
  assert.equal(launches.length, 1);
  const [{ command, args, options }] = launches;
  assert.equal(command, await realpath(process.execPath));
  assert.deepEqual(args, ['--model=sonnet']);
  assert.equal(options.cwd, join(state, 'workspaces', 'my-board'));
  assert(!Object.hasOwn(options.env, 'ANTHROPIC_API_KEY'));
  assert(!Object.hasOwn(options.env, 'CODEX_HOME'));
  assert.notEqual(options.env.CLAUDE_CONFIG_DIR, machineProfile);

  const login = await terminal.start(loginSpec);
  assert.notEqual(login.session, session);
  assert.equal((await terminal.start(loginSpec)).session, login.session);
  assert.deepEqual(launches[1].args, ['auth', 'login']);
  const profile = launches[1].options.env.CLAUDE_CONFIG_DIR;
  assert.equal(profile, options.env.CLAUDE_CONFIG_DIR);
  await writeFile(join(profile, 'test-signed-in'), '');
  assert.deepEqual(await terminal.claudeCodeStatus(spec.board), { state: 'connected' });
  assert.deepEqual(await terminal.claudeCodeStatus('MY-BOARD'), { state: 'disconnected' });
  await terminal.start({ ...loginSpec, board: 'MY-BOARD' });
  const otherProfile = launches[2].options.env.CLAUDE_CONFIG_DIR;
  assert.notEqual(otherProfile, profile);
  await writeFile(join(otherProfile, 'test-signed-in'), '');

  await terminal.start({ ...spec, contextSession: true, boardContext: 'Recent Talk and team roster' }, settings);
  assert.deepEqual(launches[3].args.slice(0, -1), ['--model=sonnet', '--']);
  assert(launches[3].args.at(-1).endsWith('Recent Talk and team roster'));
  assert.equal(launches[3].options.env.CLAUDE_CONFIG_DIR, profile);

  assert.deepEqual(await terminal.disconnectClaudeCode(spec.board), { state: 'disconnected' });
  assert.deepEqual(stopped, [launches[0], launches[1], launches[3]]);
  assert.deepEqual(await terminal.claudeCodeStatus('MY-BOARD'), { state: 'connected' });
  assert.equal(await readFile(join(machineProfile, 'test-signed-in'), 'utf8'), 'machine login');

  await writeFile(stub, 'console.log(JSON.stringify({ loggedIn: true }));');
  assert.deepEqual(await terminal.claudeCodeStatus('another-board'), { state: 'unsupported' });
  await assert.rejects(terminal.start({ ...loginSpec, board: 'another-board' }), { status: 422 });
  assert.equal(launches.length, 4);
});
