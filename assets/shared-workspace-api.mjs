const api = '/board/shared/api/';

const inviteKey = 'lambda-board:google-return';
const inviteHash = /^#(?:owner|invite)=[A-Za-z0-9_-]{43}$/;

export function googleBoardSignIn() {
  const path = location.pathname;
  if (inviteHash.test(location.hash)) {
    try { sessionStorage.setItem(inviteKey, JSON.stringify({ path, hash: location.hash })); } catch {}
  }
  return '/api/auth/google?next=' + encodeURIComponent(path);
}

function returnHash() {
  if (location.hash) return location.hash;
  try {
    const saved = JSON.parse(sessionStorage.getItem(inviteKey));
    if (saved?.path === location.pathname && inviteHash.test(saved.hash)) return saved.hash;
  } catch {}
  return '';
}

export async function sharedRequest(path, data, signal) {
  const response = await fetch(api + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data), signal,
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error), { status: response.status });
  return result;
}

export async function workspaceRoute() {
  const match = /^\/(?:board|boards|devboard)\/([a-f0-9]{32})\/?$/.exec(location.pathname);
  if (!match && !/^\/(?:board|boards|devboard)\/?$/.test(location.pathname)) return {};
  try { await sharedRequest('enter', {}, AbortSignal.timeout(4000)); } catch {}
  if (match) return { workspace: match[1], catalogue: false };
  try {
    const menu = await sharedRequest('menu', undefined, AbortSignal.timeout(4000));
    if (menu.mainAccess) return { menu };
    return { catalogue: true, menu };
  } catch (error) {
    return { catalogue: true, error };
  }
}

export async function openSharedWorkspace(workspace) {
  const link = new URLSearchParams(returnHash().slice(1));
  const claim = link.get('owner');
  const invite = link.get('invite');
  const result = claim ? await sharedRequest('claim-owner', { board: workspace, code: claim })
    : invite ? await sharedRequest(workspace + '/join', { code: invite })
      : await sharedRequest(workspace);
  if (claim || invite) {
    try { sessionStorage.removeItem(inviteKey); } catch {}
    history.replaceState(history.state, '', location.pathname + location.search);
  }
  return result;
}

export function driverTransport(workspace, account = () => '') {
  const assignmentKey = () => 'lambda-board:shared-terminal:' + workspace + ':' + (account() || '');
  function forPane(index) {
    return driverPaneTransport(workspace, () => assignmentKey() + ':pane:' + index);
  }
  return { forPane, assignmentKey };
}

function driverPaneTransport(workspace, storageKey) {
  const endpoint = workspace + '/terminal';
  const terminalId = session => session.replace(/-/g, '');
  const uuid = id => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const valid = /^[a-f0-9]{32}$/;
  function read() {
    try { return JSON.parse(sessionStorage.getItem(storageKey())); } catch { return null; }
  }
  function save(value) {
    try {
      if (value) sessionStorage.setItem(storageKey(), JSON.stringify(value));
      else sessionStorage.removeItem(storageKey());
    } catch { /* Private browsing can limit tab storage. */ }
  }
  const request = async (path, data, signal) => {
    if (path === '/sessions') {
      const kind = JSON.stringify([data.mode, data.run, data.worker]);
      const persistent = ['shell','codex','claude','worker'].includes(data.mode);
      const saved = persistent && read();
      if (saved?.kind === kind && valid.test(saved.id || '')) {
        try {
          await sharedRequest(endpoint + '/' + saved.id, { control: true }, signal);
          return { session: uuid(saved.id) };
        } catch (error) {
          if (![404,410].includes(error.status)) throw error;
          save(null);
        }
      }
      const result = await sharedRequest(endpoint, data, signal);
      if (!valid.test(result.id || '')) throw new Error('Invalid session returned by the driver.');
      if (persistent) save({ kind, id: result.id });
      return { session: uuid(result.id) };
    }
    const match = /^\/sessions\/([a-f0-9-]{36})\/(input|resize|close)$/.exec(path);
    if (!match) throw Error('Unknown driver terminal action.');
    const action = match[2];
    const command = action === 'input' ? { input: data.data, control: true }
      : action === 'resize' ? { cols: data.cols, rows: data.rows, control: true }
        : { close: true };
    const session = terminalId(match[1]);
    if (action === 'close' && read()?.id === session) save(null);
    return sharedRequest(endpoint + '/' + session, command, signal);
  };

  function output(session) {
    const stream = new EventTarget();
    const controller = new AbortController();
    const decoder = new TextDecoder();
    stream.readyState = EventSource.CONNECTING;
    let timeout;
    stream.close = () => {
      stream.readyState = EventSource.CLOSED;
      controller.abort();
      clearTimeout(timeout);
    };
    async function poll() {
      try {
        const data = await sharedRequest(endpoint + '/' + terminalId(session), {},
          AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]));
        if (controller.signal.aborted) return;
        if (stream.readyState === EventSource.CONNECTING) {
          stream.readyState = EventSource.OPEN;
          stream.dispatchEvent(new Event('open'));
        }
        for (const output of data.output) {
          const text = decoder.decode(Uint8Array.from(atob(output), char => char.charCodeAt(0)), { stream: true });
          stream.dispatchEvent(new MessageEvent('output', { data: JSON.stringify(text) }));
        }
        if (data.closed) {
          if (read()?.id === terminalId(session)) save(null);
          stream.close();
          stream.dispatchEvent(new MessageEvent('exit', { data: '{}' }));
        } else timeout = setTimeout(poll, 200);
      } catch (error) {
        if (controller.signal.aborted) return;
        if ([401, 403, 404, 410].includes(error.status)) stream.close();
        else {
          stream.readyState = EventSource.CONNECTING;
          timeout = setTimeout(poll, 600);
        }
        stream.dispatchEvent(new Event('error'));
      }
    }
    timeout = setTimeout(poll, 0);
    return stream;
  }
  return { request, output };
}
