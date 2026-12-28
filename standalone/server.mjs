import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localRequestsPerAccount } from '../assets/multiagent-defaults.mjs';
import { createProviders, requestError } from './providers.mjs';
import { createAccounts } from './accounts.mjs';
import { stateDirectory } from './state.mjs';
import { serveBoardPage } from './web.mjs';
import { createLocalBoard } from './local-board.mjs';

const host = '127.0.0.1';
const providerNames = new Set(['chatgpt', 'claude']);
const boardSource = fileURLToPath(new URL('../server.mjs', import.meta.url));
const boardPrefix = '/board/api';

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJson(req, limit = 96 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw requestError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw requestError(400, 'Invalid request.');
  }
}

function readConversation(body) {
  const { provider, messages } = body ?? {};
  if (!providerNames.has(provider) || !Array.isArray(messages) || !messages.length ||
      messages.length > 25 || messages.length % 2 !== 1) {
    throw requestError(400, 'Send a valid conversation to a connected provider.');
  }
  let length = 0;
  const conversation = messages.map((message, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    if (message?.role !== role || typeof message.content !== 'string' || !message.content.trim()) {
      throw requestError(400, 'A conversation message is invalid.');
    }
    length += message.content.length;
    return { role, content: message.content };
  });
  if (length > 30000) throw requestError(413, 'Start a new chat to continue.');
  return { provider, conversation };
}

export async function startBoard(state, commandToken = '') {
  await mkdir(state, { recursive: true, mode: 0o700 });
  const relayToken = randomBytes(32).toString('base64url');
  const env = {
    BOARD_DB: join(state, 'board.sqlite'),
    BOARD_PORT: '0',
    BOARD_ORIGINS: 'http://' + host,
    BOARD_COMMAND_HOST_TOKEN: commandToken,
    BOARD_LOCAL_RELAY_TOKEN: relayToken,
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  const child = fork(boardSource, [], { cwd: state, env, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    const port = await new Promise((accept, reject) => {
      const timer = setTimeout(() => reject(Error('Board backend did not start.')), 10000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(Error('Board backend stopped with code ' + code)); });
      child.once('message', message => {
        clearTimeout(timer);
        if (Number.isInteger(message?.boardPort) && message.boardPort > 0) accept(message.boardPort);
        else reject(Error('Board backend returned an invalid port.'));
      });
    });
    return {
      port, relayToken,
      async close() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}

function forwardBoard(req, res, board, url) {
  const headers = { ...req.headers, host: host + ':' + board.port, 'x-board-local-relay': board.relayToken };
  delete headers['x-connector-session'];
  delete headers.cookie;
  delete headers.origin;
  delete headers.connection;
  const upstream = request({
    hostname: host, port: board.port, method: req.method,
    path: url.pathname.slice(boardPrefix.length) + url.search, headers,
  }, response => {
    if (res.destroyed) {
      response.destroy();
      return;
    }
    res.writeHead(response.statusCode, response.headers);
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent && !res.destroyed) json(res, 503, { error: 'The local Board backend is unavailable.' });
    else if (!res.destroyed) res.destroy();
  });
  req.pipe(upstream);
}

export async function startConnector({ port = 4396, board, state, providers = createProviders({ state }), accountFactory } = {}) {
  const sessionToken = randomBytes(32).toString('base64url');
  const sessionBytes = Buffer.from(sessionToken);
  const busy = new Map();
  const changing = new Set();
  const queued = new Map();
  const accountStore = state && createAccounts({ state, base: providers, factory: accountFactory });
  let address;

  function startQueued(id) {
    const waiting = queued.get(id);
    if (!waiting || changing.has(id)) return;
    let count = busy.get(id) || 0;
    while (waiting.size && count < localRequestsPerAccount) {
      const next = waiting.values().next().value;
      waiting.delete(next);
      busy.set(id, ++count);
      next();
    }
    if (!waiting.size) queued.delete(id);
  }

  function reserve(id, signal, wait) {
    signal?.throwIfAborted();
    const count = busy.get(id) || 0;
    if (count < localRequestsPerAccount && !changing.has(id) && !queued.has(id)) {
      busy.set(id, count + 1);
      return;
    }
    if (!wait) throw requestError(429, 'Wait for a request on this account to finish.');
    const waiting = queued.get(id) || new Set();
    queued.set(id, waiting);
    // A team can have many workers sharing the same Stop signal.
    const cancel = signal && AbortSignal.any([signal]);
    return new Promise((resolve, reject) => {
      function ready() {
        cancel?.removeEventListener('abort', abort);
        resolve();
      }
      function abort() {
        waiting.delete(ready);
        if (!waiting.size) queued.delete(id);
        reject(cancel.reason);
      }
      cancel?.addEventListener('abort', abort, { once: true });
      waiting.add(ready);
      startQueued(id);
    });
  }

  async function changeAccount(id, operation) {
    if (busy.has(id) || changing.has(id)) throw requestError(409, 'Wait for requests on this account to finish.');
    changing.add(id);
    try {
      await operation();
    } finally {
      changing.delete(id);
      startQueued(id);
    }
  }

  async function ask(provider, conversation, signal, options = {}) {
    signal?.throwIfAborted();
    // A pinned team request can wait for a slot before probing the provider.
    const selection = accountStore && (!options.queue || !options.accountId)
      ? await accountStore.select(provider, options.accountId) : undefined;
    const id = selection?.id || (accountStore && options.accountId) || provider;
    await reserve(id, signal, options.queue);
    try {
      signal?.throwIfAborted();
      const selected = options.queue && accountStore ? await accountStore.select(provider, id) : selection;
      signal?.throwIfAborted();
      const messages = typeof conversation === 'function' ? conversation() : conversation;
      return await (selected?.client || providers).chat(provider, messages, signal, options);
    } finally {
      const remaining = busy.get(id) - 1;
      if (remaining) busy.set(id, remaining);
      else busy.delete(id);
      startQueued(id);
    }
  }

  const local = state && createLocalBoard({ state, accountStore, ask, json, readJson });

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      if (req.headers.host !== address.host || (req.headers.origin && req.headers.origin !== address.origin)) {
        throw requestError(403, 'Use the local backend address.');
      }
      const url = new URL(req.url, address);
      const { pathname } = url;
      if (await serveBoardPage(req, res, pathname)) return;
      const cookie = /(?:^|;\s*)agi_board_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
      const supplied = Buffer.from(String(req.headers['x-connector-session'] ?? cookie ?? ''));
      if (supplied.length !== sessionBytes.length || !timingSafeEqual(supplied, sessionBytes)) {
        throw requestError(401, 'Provide this local backend session token.');
      }
      if (pathname === '/api/session' && ['GET', 'POST'].includes(req.method)) {
        if (req.method === 'POST') {
          res.setHeader('Set-Cookie', 'agi_board_session=' + sessionToken + '; Path=/; HttpOnly; SameSite=Strict');
        }
        json(res, 200, { ok: true });
        return;
      }
      if (local && await local.handle(req, res, url)) return;
      if (pathname.startsWith(boardPrefix + '/')) {
        if (!board) throw requestError(503, 'The local Board backend is unavailable.');
        forwardBoard(req, res, board, url);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/accounts') {
        json(res, 200, await providers.accounts());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/profiles' && accountStore) {
        json(res, 200, { profiles: await accountStore.list() });
        return;
      }
      if (req.method !== 'POST') throw requestError(404, 'Not found.');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw requestError(415, 'Send a JSON request.');
      }
      const body = await readJson(req);
      if (accountStore && pathname === '/api/profiles') {
        json(res, 201, { profile: accountStore.add(body?.provider, body?.name) });
        return;
      }
      const profile = /^\/api\/profiles\/([a-zA-Z0-9-]+)\/(connect|disconnect|rename)$/.exec(pathname);
      if (profile && accountStore) {
        const [, id, action] = profile;
        if (action === 'rename') accountStore.rename(id, body?.name);
        else await changeAccount(id, () => accountStore.change(id, action, body));
        json(res, 200, { ok: true });
        return;
      }
      if (pathname === '/api/chat') {
        const { provider, conversation } = readConversation(body);
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const answer = await ask(provider, conversation, controller.signal, { accountId: body?.accountId });
        if (!res.destroyed) json(res, 200, { answer });
        return;
      }
      const action = /^\/api\/(connect|disconnect)\/(chatgpt|claude)$/.exec(pathname);
      if (!action) throw requestError(404, 'Not found.');
      const [, operation, provider] = action;
      const method = operation + (provider === 'chatgpt' ? 'Chatgpt' : 'Claude');
      await changeAccount(provider, () => accountStore
        ? accountStore.change(provider, operation, body) : providers[method](body?.key));
      json(res, 200, { ok: true });
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 500, {
        error: error.status ? error.message : 'The connector could not complete that request.',
      });
    }
  });
  if (local) server.once('close', () => { local.close(); accountStore.close(); });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, host, accept);
  });
  address = new URL('http://' + host + ':' + server.address().port);
  return { server, origin: address.origin, sessionToken };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let board;
  let connector;
  try {
    const port = Number(process.env.AGICONNECTOR_PORT || 4396);
    const state = stateDirectory();
    board = await startBoard(state, process.env.AGICONNECTOR_COMMAND_TOKEN);
    connector = await startConnector({ port, board, state, providers: createProviders({ state }) });
    const { origin, sessionToken } = connector;
    await writeFile(join(state, 'endpoint.json'), JSON.stringify({ origin, sessionToken }) + '\n', { mode: 0o600 });
    console.log('Open the local Board in your browser:\n' + origin + '/board/#session=' + sessionToken);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      const closed = new Promise(done => connector.server.close(done));
      connector.server.closeAllConnections();
      await Promise.all([closed, board.close()]);
      if (process.platform === 'win32') {
        // ConPTY can leave native handles open after the server and its state are closed.
        setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    connector?.server.close();
    board?.close();
    console.error(error.code === 'EADDRINUSE'
      ? 'AGI Connector is already running on that port. Stop the other instance or set AGICONNECTOR_PORT.'
      : 'AGI Connector could not start. Check the port, Node version, and local state directory.');
    process.exitCode = 1;
  }
}
