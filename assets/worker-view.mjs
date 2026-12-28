import { workerPath, workerRequest } from './worker-api.mjs';
import { workerActivity } from './worker-tree.mjs';
import { withoutTaskAcknowledgment } from './task-acknowledgment.mjs';

const drafts = new Map();
const providers = { claude: 'Claude Code', codex: 'Codex' };
const draftKey = key => 'lambda.board.worker-draft.' + key;

function draftFor(key) {
  if (!drafts.has(key)) {
    let text = '';
    try { text = sessionStorage.getItem(draftKey(key)) || ''; } catch {}
    drafts.set(key, { text, sending: false, feedback: '', listeners: new Set() });
  }
  return drafts.get(key);
}

function saveDraft(key, draft) {
  try {
    if (draft.text) sessionStorage.setItem(draftKey(key), draft.text);
    else sessionStorage.removeItem(draftKey(key));
  } catch {}
}

export function workerConversationRows({ chat, messages }, workerId) {
  const rows = [];
  for (const [index, item] of (Array.isArray(chat) ? chat : []).entries()) {
    if (typeof item?.text !== 'string') continue;
    rows.push({ id: 'chat-' + index, time: Number(item.time) || 0, role: item.role === 'tool' ? 'Activity' : item.role === 'user' ? 'You' : 'Worker', text: item.role === 'user' ? withoutTaskAcknowledgment(item.text) : item.text, activity: item.role === 'tool' });
  }
  for (const [index, item] of (Array.isArray(messages) ? messages : []).entries()) {
    if (typeof item?.text !== 'string') continue;
    rows.push({ id: 'message-' + (item.id || index), time: Number(item.time) || 0,
      role: item.sender === workerId ? 'Worker message' : 'Message to worker', text: item.sender === workerId ? item.text : withoutTaskAcknowledgment(item.text), activity: false });
  }
  return rows.sort((a, b) => a.time - b.time).slice(-500);
}

export function managedWorkerView(pane, status, { request = workerRequest, interval = 1500 } = {}) {
  const mount = document.createElement('section');
  mount.className = 'worker-session-view';
  mount.hidden = true;
  const heading = document.createElement('p');
  heading.className = 'worker-session-heading';
  const log = document.createElement('div');
  log.className = 'worker-conversation';
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Worker conversation');
  log.setAttribute('aria-live', 'off');
  log.tabIndex = 0;
  const form = document.createElement('form');
  form.className = 'worker-message-form';
  const label = document.createElement('label');
  label.className = 'worker-message-label';
  label.textContent = 'Message worker';
  const input = document.createElement('textarea');
  input.rows = 3;
  input.maxLength = 16000;
  input.placeholder = 'Send directions or ask a question…';
  input.setAttribute('aria-label', 'Message worker');
  label.append(input);
  const actions = document.createElement('div');
  actions.className = 'worker-message-actions';
  const hint = document.createElement('span');
  hint.textContent = 'Enter to send · Shift+Enter for a new line';
  const send = document.createElement('button');
  send.type = 'submit';
  send.className = 'worker-send-button';
  send.textContent = 'Send';
  const feedback = document.createElement('p');
  feedback.className = 'worker-message-feedback';
  feedback.setAttribute('role', 'status');
  actions.append(hint, send);
  form.append(label, actions, feedback);
  mount.append(heading, log, form);
  pane.append(mount);
  let active;
  let composing = false;

  function updateDraft(state) {
    if (active !== state) return;
    if (input.value !== state.draft.text) input.value = state.draft.text;
    send.disabled = state.draft.sending || !state.draft.text.trim();
    send.textContent = state.draft.sending ? 'Sending…' : 'Send';
    feedback.textContent = state.draft.feedback;
  }

  function clear() {
    if (active) {
      active.controller.abort();
      clearTimeout(active.timer);
      active.draft.listeners.delete(active.listener);
      active = undefined;
    }
    mount.hidden = true;
  }

  function renderLog(state, result) {
    const rows = workerConversationRows(result, state.workerId);
    const markup = JSON.stringify(rows);
    if (markup === state.markup) return;
    state.markup = markup;
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    state.entries ??= new Map();
    const retained = new Set(rows.map(row => row.id));
    for (const [key, entry] of state.entries) {
      if (!retained.has(key)) { entry.remove(); state.entries.delete(key); }
    }
    log.querySelector('.worker-conversation-empty')?.remove();
    rows.forEach((row, index) => {
      let entry = state.entries.get(row.id);
      if (!entry) {
        entry = document.createElement('div');
        const role = document.createElement('span');
        role.className = 'worker-chat-role';
        const text = document.createElement('div');
        text.className = 'worker-chat-text';
        entry.append(role, text);
        state.entries.set(row.id, entry);
      }
      entry.className = 'worker-chat-entry' + (row.activity ? ' worker-chat-activity' : '');
      if (entry.firstChild.textContent !== row.role) entry.firstChild.textContent = row.role;
      if (entry.lastChild.textContent !== row.text) entry.lastChild.textContent = row.text;
      if (log.children[index] !== entry) log.insertBefore(entry, log.children[index] || null);
    });
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'worker-conversation-empty';
      empty.textContent = 'Waiting for worker activity…';
      log.append(empty);
    }
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  async function poll(state) {
    try {
      const result = await request(state.path, { signal: state.controller.signal });
      if (active !== state || state.controller.signal.aborted) return;
      const worker = result.worker || {};
      const label = { working: 'Working', queued: 'Queued', idle: 'Idle' }[workerActivity(worker)];
      heading.textContent = (providers[worker.provider] || state.provider) + ' · ' + label;
      status.textContent = state.title + ' · ' + label;
      renderLog(state, result);
    } catch (error) {
      if (active === state && !state.controller.signal.aborted) status.textContent = state.title + ' · ' + error.message + ' Reconnecting…';
    } finally {
      if (active === state && !state.controller.signal.aborted) state.timer = setTimeout(() => poll(state), interval);
    }
  }

  function notify(draft) { for (const listener of draft.listeners) listener(); }
  async function submit() {
    const state = active;
    if (!state || composing || state.draft.sending || !state.draft.text.trim()) return;
    const { draft, key, path } = state;
    const text = draft.text;
    draft.sending = true;
    draft.feedback = '';
    notify(draft);
    try {
      await request(path + '/message', { data: { text } });
      if (draft.text === text) draft.text = '';
      draft.feedback = draft.text ? 'Sent. Your edited draft has been kept.' : 'Message sent.';
    } catch (error) {
      // Never replay a request automatically: a lost response may follow an
      // accepted message. The draft remains editable and available to inspect.
      draft.feedback = error.message + ' Delivery was not confirmed. Check the conversation before sending again.';
    } finally {
      draft.sending = false;
      saveDraft(key, draft);
      notify(draft);
    }
  }

  input.addEventListener('input', () => {
    if (!active) return;
    active.draft.text = input.value;
    active.draft.feedback = '';
    saveDraft(active.key, active.draft);
    notify(active.draft);
  });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  });
  form.addEventListener('submit', event => { event.preventDefault(); submit(); });

  return {
    clear,
    open(board, agent, focus = false) {
      const run = agent.values.agent_run, workerId = agent.values.agent_worker;
      const key = board + ':' + run + ':' + workerId;
      if (active?.key === key) {
        active.title = agent.title || 'Worker';
        if (focus) input.focus({ preventScroll: true });
        return;
      }
      clear();
      const draft = draftFor(key);
      const state = { key, draft, workerId, title: agent.title || 'Worker', provider: providers[agent.values.agent_provider] || 'Worker', path: workerPath(board, run, workerId), controller: new AbortController() };
      state.listener = () => updateDraft(state);
      draft.listeners.add(state.listener);
      active = state;
      composing = false;
      log.replaceChildren();
      heading.textContent = state.provider + ' · Connecting…';
      status.textContent = state.title + ' · Connecting…';
      mount.hidden = false;
      updateDraft(state);
      if (focus) input.focus({ preventScroll: true });
      poll(state);
    }
  };
}
