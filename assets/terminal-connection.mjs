import { workerRequest } from './worker-api.mjs';
import { rootAgentId } from './model.mjs';
import { terminalComposer } from './terminal-composer.mjs';
import { inputQueue, resizeQueue } from './terminal-input.mjs';

const endpoint = '/superintellegence/api/board-terminal';
const nativeEndpoint = '/superintellegence/api/board-workers/native';
let terminalAssets;
let composerStyle;

function asset(path, stylesheet = false, errorMessage = 'Terminal renderer unavailable.') {
  return new Promise((resolve, reject) => {
    const element = document.createElement(stylesheet ? 'link' : 'script');
    const url = new URL(path, import.meta.url);
    if (stylesheet) { element.rel = 'stylesheet'; element.href = url; }
    else element.src = url;
    element.onload = resolve;
    element.onerror = () => { element.remove(); reject(new Error(errorMessage)); };
    document.head.append(element);
  });
}

export function loadTerminal() {
  terminalAssets ??= Promise.all([asset('./xterm/xterm.css', true), asset('./xterm/xterm.js')]).then(() => asset('./xterm/addon-fit.js'))
    .catch(error => { terminalAssets = undefined; throw error; });
  return terminalAssets;
}

function loadComposerStyle() {
  composerStyle ??= asset('./terminal-composer.css', true, 'Terminal composer stylesheet unavailable.')
    .catch(error => { composerStyle = undefined; throw error; });
  return composerStyle;
}

export async function terminalRequest(path, data, signal, service = endpoint, keepalive = false) {
  const write = data !== undefined;
  const response = await fetch(service + path, {
    method: write ? 'POST' : 'GET',
    headers: write ? { 'Content-Type': 'application/json', 'X-Lambda-Request': '1' } : {},
    credentials: 'same-origin', body: write ? JSON.stringify(data) : undefined, signal, keepalive
  });
  const failure = message => Object.assign(new Error(message), { status: response.status });
  if (response.status === 403) throw failure('This account does not have driver access.');
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    if (response.status === 401) throw failure(problem.code === 'local_session_required'
      ? problem.error : 'Lambda sign-in is required to reach the driver.');
    if (['terminal_bridge_unconfigured', 'terminal_bridge_offline', 'repair_gateway_offline'].includes(problem.code)) {
      throw failure(problem.error);
    }
    if (response.status === 404 || response.status === 503) throw failure('Terminal bridge unavailable on the driver.');
    throw failure(problem.error || 'Terminal connection failed.');
  }
  return response.json();
}

export function providerFor(agent) {
  if (['codex', 'claude', 'claude-code'].includes(agent.values?.agent_provider)) return agent.values.agent_provider;
  try {
    if (JSON.parse(localStorage.getItem('lambda.board.multiagent.routing'))?.prefer === 'claude') return 'claude';
  } catch {}
  return 'codex';
}

function terminalTheme() {
  const style = getComputedStyle(document.documentElement);
  return { background: style.getPropertyValue('--paper').trim(), foreground: style.getPropertyValue('--ink').trim() };
}

export function terminalConnection(pane, status, { idle = 'Select an agent in the minimap', onOutput, onScreen, onExit, onError, service = endpoint, transport } = {}) {
  const mount = document.createElement('div');
  mount.className = 'terminal-emulator';
  mount.hidden = true;
  pane.append(mount);
  let active;
  let composer;
  const request = (path, data, signal) => terminalRequest(path, data, signal, service);

  function stop() {
    if (active) {
      active.controller.abort();
      active.queue?.close();
      active.resize?.close();
      composer?.unbind(active.session);
      active.stream?.close();
      active.observer?.disconnect();
      active.themeObserver?.disconnect();
      clearTimeout(active.pendingReconnect);
      active.terminal?.dispose();
      active = undefined;
    }
    mount.hidden = true;
    status.removeAttribute('title');
    status.removeAttribute('data-terminal-error');
  }

  function clear() {
    stop();
    composer?.hide();
    status.textContent = idle;
  }

  // Only agent sessions get the local composer; sign-in and SSH stay raw terminals.
  async function connect(key, name, path, data, focus, recover = false, compose = false, loginSession, paste) {
    const sessionService = (loginSession || (compose && service === endpoint)) ? nativeEndpoint : service;
    const sessionRequest = transport?.request || ((path, data, signal) => terminalRequest(path, data, signal, sessionService));
    if (active?.key === key && active.connected && !data?.launchWithSettings && !data?.boardContext) {
      if (focus) (compose && !active.readOnly ? composer : active.terminal)?.focus();
      return;
    }
    const opener = document.activeElement;
    stop();
    if (compose) {
      composer ??= terminalComposer(pane, mount);
      composer.show(key, name, compose.provider, compose.changeSpeed);
      if (focus && (document.activeElement === opener || pane.contains(document.activeElement))) composer.focus();
    } else composer?.hide();
    status.textContent = name + ' · Connecting to driver…';
    const state = { key, controller: new AbortController(), service: sessionService };
    active = state;
    const { signal } = state.controller;
    try {
      const [connection] = await Promise.all([loginSession ? { session: loginSession } : sessionRequest(path, data, signal), compose && loadComposerStyle()]);
      if (signal.aborted) return;
      if (!/^[a-f0-9-]{36}$/.test(connection.session || '')) throw new Error('Invalid session returned by the driver.');
      const base = '/sessions/' + connection.session;
      state.sessionPath = base;
      state.readOnly = connection.readOnly === true;
      const editable = compose && !state.readOnly;
      if (state.readOnly) {
        composer?.hide();
        status.title = 'Read-only terminal';
      }
      await loadTerminal();
      if (signal.aborted) return;
      const term = new window.Terminal({
        cursorBlink: true, fontSize: 13, scrollback: 5000, fontFamily: 'Menlo, Consolas, ui-monospace, monospace',
        macOptionIsMeta: true, minimumContrastRatio: 1, disableStdin: state.readOnly,
        vtExtensions: { kittyKeyboard: true, win32InputMode: true },
        ...(connection.windowsPty && { windowsPty: { backend: 'conpty' } }),
        theme: terminalTheme()
      });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      state.terminal = term;
      mount.hidden = false;
      term.open(mount);
      if (connection.windowsPty && compose?.provider === 'codex') {
        // The Windows PTY owns cursor reports. A second reply from this
        // rendering client can arrive as Escape and interrupt a Codex turn.
        const cursorPositionQuery = params => params.length === 1 && params[0] === 6;
        term.parser.registerCsiHandler({ final: 'n' }, cursorPositionQuery);
        term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, cursorPositionQuery);
      }
      if (!editable && focus && (document.activeElement === opener || pane.contains(document.activeElement))) term.focus();
      state.themeObserver = new MutationObserver(() => { term.options.theme = terminalTheme(); });
      state.themeObserver.observe(document.documentElement, { attributeFilter: ['data-theme', 'style'] });
      if (!state.readOnly) {
        state.queue = inputQueue(input => sessionRequest(base + '/input', { data: input }, signal), {
          onError: error => { if (!signal.aborted) status.textContent = name + ' · ' + error.message; }
        });
        // Claude keeps its caret visible while focus moves from xterm to the overlay.
        term.onData(text => {
          if (text === '\x1b[O' && state.session?.focusHeld?.()) return;
          state.queue.write(text);
        });
      }
      if (editable) {
        state.session = {
          signal,
          terminal: term,
          ready: () => active === state && Boolean(state.connected) && !signal.aborted,
          bracketed: () => term.modes.bracketedPasteMode,
          applicationCursor: () => term.modes.applicationCursorKeysMode,
          lastOutput: () => state.lastOutput ?? -Infinity,
          // Ordered with keyboard input: write() coalesces, send() is written alone and acknowledged.
          send: input => state.queue.send(input),
          write: input => state.queue.write(input),
          idle: () => state.queue.idle(),
          pending: () => state.queue.pending,
          failures: () => state.queue.failures,
          lastAck: () => state.queue.lastAck,
          // Redraws, cursor moves, scrolling and buffer switches can move the CLI's input box.
          observe(callback) {
            const subscriptions = [term.onRender(callback), term.onCursorMove(callback), term.onScroll(callback),
              term.onResize(callback), term.buffer.onBufferChange(callback)];
            return { dispose: () => { for (const subscription of subscriptions) subscription.dispose(); } };
          },
          // Focus reports for the message box, sent only when the CLI asked for them (DECSET 1004).
          focusHeld: () => false,
          reportFocus(focused) {
            if (term.modes.sendFocusMode) state.queue.write(focused ? '\x1b[I' : '\x1b[O');
          },
          direct: () => term.focus()
        };
        composer.bind(state.session);
      }
      if (!connection.report) {
        state.resize = resizeQueue(size => sessionRequest(base + '/resize', size, signal));
        term.onResize(({ cols, rows }) => state.resize.write({ cols, rows }));
      }
      state.observer = new ResizeObserver(() => {
        if (mount.offsetWidth && mount.offsetHeight) fit.fit();
      });
      state.observer.observe(mount);
      fit.fit();
      state.stream = transport ? transport.output(connection.session) : new EventSource(sessionService + base + '/output');
      let replays = 0;
      state.stream.addEventListener('output', event => {
        const chunk = JSON.parse(event.data);
        state.lastOutput = performance.now();
        if (event.lastEventId === 'replay') {
          // Historical terminal queries were already answered when they were live.
          replays++;
          term.options.disableStdin = true;
          term.write(chunk, () => {
            replays--;
            if (signal.aborted) return;
            if (!replays) term.options.disableStdin = state.readOnly || state.ended === true;
            onScreen?.(term.buffer.active);
          });
        } else term.write(chunk, onScreen && (() => { if (!signal.aborted) onScreen(term.buffer.active); }));
        onOutput?.(chunk);
      });
      // Another tab, pane or device viewing this session may have resized it last. A CLI drawn
      // for a different size than this terminal leaves stale lines (repeated spinner rows), so
      // this view states its size when it connects and whenever it is used again.
      let asserted = 0;
      const assertSize = () => {
        if (!mount.offsetWidth || performance.now() - asserted < 1500) return;
        asserted = performance.now();
        state.resize?.write({ cols: term.cols, rows: term.rows });
      };
      pane.addEventListener('focusin', assertSize, { signal });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') assertSize(); }, { signal });
      state.stream.addEventListener('open', () => {
        state.connected = true;
        status.textContent = name;
        if (paste && state.queue) { term.paste(paste); paste = undefined; }
        asserted = 0;
        assertSize();
      });
      state.stream.addEventListener('exit', event => {
        state.connected = false;
        state.ended = true;
        state.stream.close();
        term.options.disableStdin = true;
        status.textContent = name + (connection.report ? ' · Worker report' : ' · Session ended');
        onExit?.(JSON.parse(event.data));
      });
      state.stream.addEventListener('error', () => {
        state.connected = false;
        if (state.stream.readyState !== EventSource.CLOSED) {
          status.textContent = name + ' · Reconnecting…';
          return;
        }
        if (recover) {
          status.textContent = name + ' · Reopening terminal…';
          const restoreFocus = mount.contains(document.activeElement) || Boolean(editable && composer.element.contains(document.activeElement));
          const resume = data?.contextSession ? { ...data, boardContext: undefined } : data;
          state.pendingReconnect = setTimeout(() => {
            if (!signal.aborted) connect(key, name, path, resume, restoreFocus, recover, compose);
          }, 700);
        } else {
          state.ended = true;
          term.options.disableStdin = true;
          status.textContent = name + ' · Connection ended';
        }
      });
    } catch (error) {
      if (!signal.aborted) {
        state.ended = true;
        status.textContent = name + ' · ' + error.message;
        status.toggleAttribute('data-terminal-error', true);
        onError?.(error);
      }
    }
  }

  function open(board, agent, focus = false, savedSettings = false, context, workerChat = false) {
    const name = (agent.title || 'Agent') + (context ? ' · Board context' : '');
    if (board === 'agent-tree-preview') {
      clear();
      status.textContent = name + ' · Preview';
      return;
    }
    const provider = providerFor(agent);
    const run = agent.values.agent_run;
    const worker = agent.values.agent_worker;
    const reference = run && worker ? { run, worker } : {};
    if (transport) {
      if (agent.id === rootAgentId) return openDriver('codex', name);
      if (reference.run) return openDriver('worker', name, { ...reference, provider });
      return closeRemote();
    }
    const changeSpeed = provider === 'codex' && run && worker ? speed => workerRequest(
      '/boards/' + encodeURIComponent(board) + '/runs/' + encodeURIComponent(run) +
      '/workers/' + encodeURIComponent(worker) + '/settings',
      { data: { operation: 'worker_speed', speed } }
    ) : null;
    const mode = workerChat && run ? ':worker-chat' : context ? ':board-context' : savedSettings ? ':saved-settings' : '';
    const data = { board, agent: agent.id, provider, ...reference };
    if (savedSettings) data.launchWithSettings = true;
    if (context) data.contextSession = true;
    if (typeof context === 'string') data.boardContext = context;
    if (workerChat && run) data.workerChat = true;
    return connect(board + ':' + agent.id + ':' + provider + mode, name, '/sessions', data, focus, true,
      data.workerChat ? { provider: 'worker' } : provider === 'claude-code' ? false : { provider, changeSpeed });
  }

  function signIn(provider, name) {
    return connect('login:' + provider, name, '/accounts/' + provider + '/login', {}, true);
  }

  function attachLogin(provider, name, session) {
    return connect('login:' + provider, name, null, null, true, false, false, session);
  }

  function openRepair() {
    return connect('repair', 'Windows SSH', '/sessions', {}, true);
  }

  function closeRemote() {
    const current = active;
    clear();
    if (current?.sessionPath && !current.readOnly) {
      const path = current.sessionPath + '/close';
      return (transport ? transport.request(path, {}) : terminalRequest(path, {}, undefined, current.service, true)).catch(() => {});
    }
  }

  async function openDriver(mode, name, reference, paste) {
    const key = reference?.run ? 'driver:' + mode + ':' + reference.run + ':' + reference.worker
      : reference?.board ? 'driver:' + mode + ':' + reference.board : 'driver:' + mode;
    if (active?.key === key && !active.ended) {
      if (active.connected) (composer?.element.hidden ? active.terminal : composer || active.terminal)?.focus();
      if (paste && active.connected) active.terminal?.paste(paste);
      if (!paste || active.connected) return;
    }
    await closeRemote();
    const provider = ['codex', 'claude'].includes(mode) ? mode : reference?.provider;
    return connect(key, name, '/sessions', { mode, ...reference }, true, false, provider ? { provider } : false, undefined, paste);
  }

  function finishCodexLogin(url) {
    if (active?.key !== 'login:codex' || !active.sessionPath) throw new Error('Start a Codex sign-in first.');
    return request(active.sessionPath + '/callback', { url }, active.controller.signal);
  }

  clear();
  return { clear, open, signIn, attachLogin, openRepair, closeRemote, finishCodexLogin, openDriver };
}
