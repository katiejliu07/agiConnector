import { applyChanges, id } from './model.mjs';
import { compactWorkerLayout } from './worker-tree.mjs';

const endpoint = '/board/api/boards';
const workspaces = '/board/api/workspaces';
const recordPath = record => `${record.site ? workspaces : endpoint}/${record.id}`;
export const isSynced = record => Boolean(record?.site || record?.secret);

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export function renderedBoard(record) {
  const board = (record.pending || []).reduce((model, operation) => applyChanges(model, operation.changes), record.board);
  return compactWorkerLayout(board);
}

async function request(url, { record, data, signal } = {}) {
  const headers = {};
  if (record?.secret && !record.site) headers.Authorization = `Bearer ${record.secret}`;
  if (data) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { method: data ? 'POST' : 'GET', headers, body: data && JSON.stringify(data), signal });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(Error(result.error || 'The board could not be reached.'), { status: response.status });
  }
  return response;
}

export async function listWorkspaces() {
  const response = await request(workspaces, { signal: AbortSignal.timeout(5000) });
  return (await response.json()).workspaces;
}

export async function fetchWorkspace(boardId) {
  return (await request(`${workspaces}/${boardId}`, { signal: AbortSignal.timeout(5000) })).json();
}

export async function registerWorkspace(record, client) {
  const data = { board: record.board, client };
  return (await request(`${workspaces}/${record.id}/register`, {
    record, data, signal: AbortSignal.timeout(5000)
  })).json();
}

export async function archiveWorkspace(boardId) {
  await request(`${workspaces}/${boardId}/archive`, { data: {}, signal: AbortSignal.timeout(5000) });
}

export async function joinBoard(invite) {
  const [boardId, secret] = invite.split('.');
  if (!/^[\w-]{22}$/.test(boardId || '') || !/^[\w-]{43}$/.test(secret || '')) throw Error('This invite is invalid.');
  const response = await request(`${endpoint}/${boardId}`, { record: { secret } });
  return { ...await response.json(), secret };
}

export function createSync({ onChange, onPresence, onConnection, onError }) {
  const client = id();
  const sending = new Set();
  let active;
  let controller;
  let connected = false;
  let presence = { x: null, y: null, selected: [] };
  let lastPresence = 0;
  let presenceTimer;
  let name = 'Guest ' + client.slice(0, 4).toUpperCase();

  function accept(record, data) {
    if (data.revision >= record.revision) {
      record.revision = data.revision;
      record.board = data.board;
    }
    if (data.opId) record.pending = record.pending.filter(operation => operation.opId !== data.opId);
    onChange(record);
  }

  async function drain(record) {
    if (!isSynced(record) || !record.pending?.length || sending.has(record.id)) return;
    sending.add(record.id);
    let retry = false;
    try {
      while (record.pending.length) {
        const body = record.pending[0];
        const response = await request(`${recordPath(record)}/edit`, { record, data: body });
        accept(record, await response.json());
      }
    } catch (error) {
      if ([400, 401, 403, 404, 413].includes(error.status)) {
        record.syncError = error.message;
        onError(error.message);
      } else retry = true;
    } finally {
      sending.delete(record.id);
      onChange(record);
      if (retry) setTimeout(() => drain(record), 2500);
    }
  }

  function postPresence(record = active, leave = false) {
    if (!isSynced(record) || (!connected && !leave)) return;
    lastPresence = Date.now();
    request(`${recordPath(record)}/presence`, { record, data: { ...presence, client, name, leave } }).catch(() => {});
  }

  function setPresence(update) {
    presence = { ...presence, ...update };
    if (!connected || presenceTimer) return;
    const wait = Math.max(0, 95 - (Date.now() - lastPresence));
    presenceTimer = setTimeout(() => {
      presenceTimer = undefined;
      postPresence();
    }, wait);
  }

  async function listen(record, signal) {
    while (!signal.aborted) {
      try {
        const response = await request(`${recordPath(record)}/events`, { record, signal });
        if (signal.aborted) return;
        connected = true;
        onConnection(true);
        postPresence();
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value;
          let delimiter;
          while ((delimiter = buffer.indexOf('\n\n')) !== -1) {
            const message = buffer.slice(0, delimiter);
            buffer = buffer.slice(delimiter + 2);
            const match = /^event: (\w+)\ndata: ([\s\S]+)$/.exec(message);
            if (!match) continue;
            const payload = JSON.parse(match[2]);
            if (match[1] === 'board') accept(record, payload);
            if (match[1] === 'presence') onPresence(payload.filter(peer => peer.client !== client));
          }
        }
      } catch (error) {
        if (!signal.aborted && [401, 403, 404].includes(error.status)) {
          onError(error.message);
          break;
        }
      }
      if (signal.aborted) return;
      connected = false;
      onConnection(false);
      onPresence([]);
      await delay(2400);
    }
    if (!signal.aborted) {
      connected = false;
      onConnection(false);
      onPresence([]);
    }
  }

  setInterval(() => postPresence(), 5000);
  return {
    activate(record) {
      if (isSynced(active) && connected) postPresence(active, true);
      controller?.abort();
      controller = new AbortController();
      active = record;
      connected = false;
      presence = { x: null, y: null, selected: [] };
      onConnection(false);
      onPresence([]);
      if (isSynced(record)) {
        record.pending ||= [];
        listen(record, controller.signal);
        if (record.pending.length && !record.syncError) drain(record);
      }
    },
    enqueue(record, changes) {
      record.pending ||= [];
      record.pending.push({ opId: id(), changes });
      onChange(record);
      if (!record.syncError) drain(record);
    },
    flush: drain,
    setPresence,
    setName(value) { name = value.trim().slice(0, 24) || name; postPresence(); },
    getName() { return name; }
  };
}
