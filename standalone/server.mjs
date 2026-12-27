import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProviders, requestError } from './providers.mjs';
import { stateDirectory } from './state.mjs';

const host = '127.0.0.1';
const providerNames = new Set(['chatgpt', 'claude']);
const boardSource = fileURLToPath(new URL('../server.mjs', import.meta.url));
const boardPrefix = '/board/api';

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 96 * 1024) throw requestError(413, 'The request is too large.');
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
  const child = fork(boardSource, [], { cwd: state, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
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

export async function startConnector({ port = 4396, providers = createProviders(), board } = {}) {
  const sessionToken = randomBytes(32).toString('base64url');
  const sessionBytes = Buffer.from(sessionToken);
  const busy = new Set();
  const changing = new Set();
  let address;

  async function changeAccount(provider, operation) {
    if (busy.has(provider) || changing.has(provider)) throw requestError(409, 'Wait for the current request to finish.');
    changing.add(provider);
    try {
      await operation();
    } finally {
      changing.delete(provider);
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      if (req.headers.host !== address.host || (req.headers.origin && req.headers.origin !== address.origin)) {
        throw requestError(403, 'Use the local backend address.');
      }
      const url = new URL(req.url, address);
      const { pathname } = url;
      if (req.method === 'GET' && pathname === '/') {
        json(res, 200, { service: 'AGI Connector Board backend', board: '/board/api', accounts: '/api/accounts' });
        return;
      }
      const supplied = Buffer.from(String(req.headers['x-connector-session'] ?? ''));
      if (supplied.length !== sessionBytes.length || !timingSafeEqual(supplied, sessionBytes)) {
        throw requestError(401, 'Provide this local backend session token.');
      }
      if (pathname.startsWith(boardPrefix + '/')) {
        if (!board) throw requestError(503, 'The local Board backend is unavailable.');
        forwardBoard(req, res, board, url);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/accounts') {
        json(res, 200, await providers.accounts());
        return;
      }
      if (req.method !== 'POST') throw requestError(404, 'Not found.');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw requestError(415, 'Send a JSON request.');
      }
      const body = await readJson(req);
      if (pathname === '/api/chat') {
        const { provider, conversation } = readConversation(body);
        if (busy.has(provider) || changing.has(provider)) throw requestError(409, 'Wait for the current request to finish.');
        busy.add(provider);
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        try {
          const answer = await providers.chat(provider, conversation, controller.signal);
          if (!res.destroyed) json(res, 200, { answer });
        } finally {
          busy.delete(provider);
        }
        return;
      }
      const action = /^\/api\/(connect|disconnect)\/(chatgpt|claude)$/.exec(pathname);
      if (!action) throw requestError(404, 'Not found.');
      const [, operation, provider] = action;
      const method = operation + (provider === 'chatgpt' ? 'Chatgpt' : 'Claude');
      await changeAccount(provider, () => providers[method](body?.key));
      json(res, 200, { ok: true });
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 500, {
        error: error.status ? error.message : 'The connector could not complete that request.',
      });
    }
  });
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
    connector = await startConnector({ port, board, providers: createProviders({ state }) });
    const { origin, sessionToken } = connector;
    await writeFile(join(state, 'endpoint.json'), JSON.stringify({ origin, sessionToken }) + '\n', { mode: 0o600 });
    console.log('AGI Connector backend listening at ' + origin);
    console.log('In a second terminal, run npm run ai -- accounts');
    const stop = () => {
      connector.server.close();
      connector.server.closeAllConnections();
      board.close();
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
