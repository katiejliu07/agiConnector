import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { applyChanges, cleanBoard, isId } from './assets/model.mjs';
import { compactWorkerLayout, isManagedWorker } from './assets/worker-tree.mjs';
import { createCommandStore } from './command.mjs';

const db = new DatabaseSync(process.env.BOARD_DB || './board.sqlite');
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, revision INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS site_workspaces (
    id TEXT PRIMARY KEY REFERENCES boards(id), archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS workspace_imports (
    board_id TEXT NOT NULL, client TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (board_id, client)
  );
  CREATE TABLE IF NOT EXISTS operations (
    board_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (board_id, id)
  );
`);
const get = db.prepare('SELECT * FROM boards WHERE id = ?');
const add = db.prepare('INSERT INTO boards VALUES (?, ?, 0, ?)');
const site = db.prepare('SELECT archived FROM site_workspaces WHERE id = ?');
const register = db.prepare('INSERT OR IGNORE INTO site_workspaces (id) VALUES (?)');
const archive = db.prepare('UPDATE site_workspaces SET archived = 1 WHERE id = ?');
const roster = db.prepare(`
  SELECT boards.id, boards.revision, json_extract(boards.body, '$.name') AS name, site_workspaces.archived
  FROM site_workspaces JOIN boards USING (id)
  ORDER BY site_workspaces.rowid
`);
const saveImport = db.prepare('INSERT OR IGNORE INTO workspace_imports VALUES (?, ?, ?)');
const update = db.prepare('UPDATE boards SET revision = ?, body = ? WHERE id = ?');
const seen = db.prepare('SELECT revision FROM operations WHERE board_id = ? AND id = ?');
const remember = db.prepare('INSERT INTO operations VALUES (?, ?, ?)');
const boardCount = db.prepare('SELECT count(*) AS count FROM boards');
const clients = new Map();
const creations = new Map();
const hash = secret => createHash('sha256').update(secret).digest('hex');
const token = size => randomBytes(size).toString('base64url');
const snapshot = row => ({ id: row.id, revision: row.revision, board: compactWorkerLayout(JSON.parse(row.body)) });
const localRelay = process.env.BOARD_LOCAL_RELAY_TOKEN;
const localRelayHash = localRelay ? Buffer.from(hash(localRelay)) : null;
const commandToken = process.env.BOARD_COMMAND_HOST_TOKEN;
const commandHostHash = /^[A-Za-z0-9_-]{32,128}$/.test(commandToken || '')
  ? Buffer.from(hash(commandToken)) : null;
const commandStore = commandHostHash ? createCommandStore(db) : null;
const allowedOrigins = new Set((process.env.BOARD_ORIGINS || 'https://lambdainstitute.com,https://www.lambdainstitute.com').split(','));

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req, max = 7000000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(Error('The board exceeds the size limit.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw Object.assign(Error('Invalid request.'), { status: 400 });
  }
}

function channel(boardId) {
  if (!clients.has(boardId)) clients.set(boardId, { streams: new Set(), peers: new Map() });
  return clients.get(boardId);
}

function send(stream, type, data) {
  if (stream.writableLength > 1024 * 1024 || stream.destroyed) {
    stream.destroy();
    return;
  }
  stream.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(boardId, type, data) {
  for (const stream of clients.get(boardId)?.streams || []) send(stream, type, data);
}

function subscribe(res, row) {
  const active = channel(row.id);
  if (active.streams.size >= 40) return json(res, 429, { error: 'This board has reached its live connection limit.' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no'
  });
  active.streams.add(res);
  res.on('close', () => active.streams.delete(res));
  send(res, 'board', snapshot(row));
  send(res, 'presence', [...active.peers.values()]);
}

function presence(req, res, row, body) {
  const { client, name, x, y, selected } = body;
  if (!isId(client)) return json(res, 400, { error: 'Invalid participant.' });
  const active = channel(row.id);
  if (!active.peers.has(client) && active.peers.size >= 60) return json(res, 429, { error: 'Board is busy.' });
  if (body.leave === true) active.peers.delete(client);
  else {
    const coordinate = value => typeof value === 'number' && Math.abs(value) <= 10000000 ? Math.round(value) : null;
    active.peers.set(client, {
      client, name: String(name || 'Guest').trim().slice(0, 24) || 'Guest',
      x: coordinate(x), y: coordinate(y),
      selected: Array.isArray(selected) ? selected.filter(isId).slice(0, 30) : [],
      expires: Date.now() + 12000
    });
  }
  broadcast(row.id, 'presence', [...active.peers.values()]);
  return json(res, 200, { ok: true });
}

function isLegacyPlacement(board, changes) {
  if (Object.keys(changes).length !== 1 || !Array.isArray(changes.items) || !changes.items.length) return false;
  const ids = new Set(board.items.filter(isManagedWorker).map(item => item.id));
  return changes.items.every(action => action?.patch && ids.has(action.id) &&
    Object.keys(action).length === 2 && Object.keys(action.patch).length === 2 &&
    Number.isFinite(action.patch.x) && Number.isFinite(action.patch.y));
}

function apply(boardId, opId, changes) {
  if (!isId(opId) || !changes || typeof changes !== 'object') throw Object.assign(Error('Invalid edit.'), { status: 400 });
  let data;
  let changed = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = get.get(boardId);
    if (seen.get(boardId, opId)) {
      data = { ...snapshot(row), opId };
    } else {
      const previous = JSON.parse(row.body);
      // Older tabs send derived worker positions on each poll. Preserve the
      // acknowledgement even when there is no Board revision to broadcast.
      const board = compactWorkerLayout(isLegacyPlacement(previous, changes) ? previous : applyChanges(previous, changes));
      const body = JSON.stringify(board);
      if (Buffer.byteLength(body) > 6000000) throw Object.assign(Error('The board exceeds the size limit.'), { status: 413 });
      changed = body !== row.body;
      const revision = changed ? row.revision + 1 : row.revision;
      if (changed) update.run(revision, body, boardId);
      // This receipt contains no payload. Clients can retry persisted edits
      // after an arbitrary offline interval, so the receipt cannot expire.
      remember.run(boardId, opId, revision);
      data = { id: boardId, revision, board, opId };
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (changed) broadcast(boardId, 'board', data);
  return data;
}

function boardBody(board) {
  const body = JSON.stringify(compactWorkerLayout(cleanBoard(board)));
  if (Buffer.byteLength(body) > 6000000) {
    throw Object.assign(Error('The board exceeds the size limit.'), { status: 413 });
  }
  return body;
}

function hasLegacyAccess(req, row) {
  const secret = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1];
  return Boolean(secret && timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(hash(secret))));
}

// The website's verified-account gate runs before Caddy forwards these routes.
async function siteWorkspace(req, res, boardId, action) {
  if (action === 'register' && req.method === 'POST') {
    const data = await readBody(req);
    if (!isId(data.client) || !data.board || Array.isArray(data.board) || typeof data.board !== 'object') {
      return json(res, 400, { error: 'Invalid workspace.' });
    }
    const body = boardBody(data.board);
    const existing = get.get(boardId);
    const current = site.get(boardId);
    if (current?.archived) return json(res, 410, { error: 'This board was archived.' });
    if (existing && !current && !hasLegacyAccess(req, existing)) {
      return json(res, 409, { error: 'Open the original share link to move this workspace.' });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!existing) add.run(boardId, hash(token(32)), body);
      register.run(boardId);
      if (existing && existing.body !== body) saveImport.run(boardId, data.client, body);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return json(res, existing ? 200 : 201, snapshot(get.get(boardId)));
  }

  const current = site.get(boardId);
  if (!current || current.archived) return json(res, 404, { error: 'This board is unavailable.' });
  const row = get.get(boardId);
  if (!action && req.method === 'GET') return json(res, 200, snapshot(row));
  if (action === 'events' && req.method === 'GET') return subscribe(res, row);
  if (action === 'presence' && req.method === 'POST') return presence(req, res, row, await readBody(req, 10000));
  if (action === 'edit' && req.method === 'POST') {
    const { opId, changes } = await readBody(req);
    if (site.get(boardId).archived) return json(res, 404, { error: 'This board is unavailable.' });
    return json(res, 200, apply(boardId, opId, changes));
  }
  if (action === 'archive' && req.method === 'POST') {
    archive.run(boardId);
    for (const stream of clients.get(boardId)?.streams || []) stream.end();
    clients.delete(boardId);
    return json(res, 200, { ok: true });
  }
  return json(res, 405, { error: 'Method is not supported.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method;
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (localRelayHash && !timingSafeEqual(localRelayHash, Buffer.from(hash(req.headers['x-board-local-relay'] || '')))) {
      return json(res, 401, { error: 'Use the local Board gateway.' });
    }
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return json(res, 403, { error: 'Origin is not allowed.' });
    const command = /^\/workspaces\/([a-zA-Z0-9_-]{1,80})\/command\/([a-zA-Z0-9_-]{1,80})(\/feed)?$/.exec(pathname);
    if (command) {
      if (!commandStore) return json(res, 404, { error: 'Not found.' });
      const bearer = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization || '')?.[1];
      if (!bearer || !timingSafeEqual(commandHostHash, Buffer.from(hash(bearer)))) {
        return json(res, 403, { error: 'Command requires a trusted host.' });
      }
      const [, boardId, runId, feed] = command;
      if (feed) {
        if (method !== 'GET') return json(res, 405, { error: 'Method is not supported.' });
        const after = searchParams.get('after');
        if (after !== null && !/^\d+$/.test(after)) return json(res, 400, { error: 'Invalid feed cursor.' });
        return json(res, 200, commandStore.feed(boardId, runId, after === null ? null : Number(after)));
      }
      if (method === 'GET') return json(res, 200, commandStore.get(boardId, runId));
      if (method === 'POST') return json(res, 200, commandStore.apply(boardId, runId, await readBody(req, 65536)));
      return json(res, 405, { error: 'Method is not supported.' });
    }
    if (method === 'GET' && pathname === '/health') return json(res, 200, { ok: true });
    if (pathname === '/workspaces' && method === 'GET') {
      return json(res, 200, { workspaces: roster.all() });
    }
    const workspace = /^\/workspaces\/([a-zA-Z0-9_-]{1,80})(?:\/(register|events|edit|presence|archive))?$/.exec(pathname);
    if (workspace) return await siteWorkspace(req, res, workspace[1], workspace[2]);
    if (method === 'POST' && pathname === '/boards') {
      const source = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
      const now = Date.now();
      const bucket = creations.get(source) || { count: 0, until: now + 900000 };
      if (bucket.count >= 15 || boardCount.get().count >= 5000) return json(res, 429, { error: 'Board creation limit reached. Try again later.' });
      bucket.count += 1;
      creations.set(source, bucket);
      const board = cleanBoard(await readBody(req));
      const body = JSON.stringify(board);
      if (Buffer.byteLength(body) > 6000000) return json(res, 413, { error: 'The board exceeds the size limit.' });
      const id = token(16);
      const secret = token(32);
      add.run(id, hash(secret), body);
      return json(res, 201, { id, secret, revision: 0, board });
    }

    const route = /^\/boards\/([a-zA-Z0-9_-]{22})(?:\/(events|edit|presence))?$/.exec(pathname);
    if (!route) return json(res, 404, { error: 'Not found.' });
    const row = get.get(route[1]);
    if (!row || site.get(row.id)?.archived || !hasLegacyAccess(req, row)) {
      return json(res, 404, { error: 'This invite is invalid or unavailable.' });
    }
    const action = route[2];
    if (method === 'GET' && !action) return json(res, 200, snapshot(row));
    if (method === 'GET' && action === 'events') return subscribe(res, row);
    if (method === 'POST' && action === 'presence') return presence(req, res, row, await readBody(req, 10000));
    if (method === 'POST' && action === 'edit') {
      const { opId, changes } = await readBody(req);
      return json(res, 200, apply(row.id, opId, changes));
    }
    return json(res, 405, { error: 'Method is not supported.' });
  } catch (error) {
    if (!error.status) console.error(error.message);
    if (!res.headersSent && !res.destroyed) json(res, error.status || 500, { error: error.status ? error.message : 'An unexpected error occurred.' });
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [boardId, active] of clients) {
    const before = active.peers.size;
    for (const [client, peer] of active.peers) if (peer.expires < now) active.peers.delete(client);
    if (!active.streams.size && !active.peers.size) clients.delete(boardId);
    else if (before !== active.peers.size) broadcast(boardId, 'presence', [...active.peers.values()]);
  }
  for (const [source, bucket] of creations) if (bucket.until < now) creations.delete(source);
}, 3000).unref();

setInterval(() => {
  for (const { streams } of clients.values()) {
    for (const stream of streams) if (stream.writableLength < 1024 * 1024) stream.write(': heartbeat\n\n');
  }
}, 15000).unref();

server.listen(Number(process.env.BOARD_PORT || 4385), '127.0.0.1', () => {
  if (process.send) process.send({ boardPort: server.address().port });
});
if (localRelay && process.connected) {
  process.once('disconnect', () => {
    server.close(() => db.close());
    server.closeAllConnections();
  });
}
