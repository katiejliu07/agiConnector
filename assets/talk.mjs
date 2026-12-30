import { createDotManager, dotRequest, primaryDot } from './talk-dots.mjs?v=claude-dot-settings-20261224';
import { createPeopleChat } from './talk-people.mjs?v=talk-controls';
import { extraDotRequest, isDeployCommand, withoutWebDevContext } from './web-dev.mjs?v=studio-comments';
import { talkVoice } from './talk-voice.mjs';
import { withTaskAcknowledgment, withoutTaskAcknowledgment } from './task-acknowledgment.mjs';
import { talkAccountUsage } from './talk-account-usage.mjs';
import { workerRequest } from './worker-api.mjs';
import { fileDownloadUrl, filePreviewUrl, uploadFiles } from './board-files.mjs';

const storagePrefix = 'lambda-board:talk:v1:';
const maxAttachments = 20;
const maxMessageCharacters = 16000;
const activeDot = new Set(['queued', 'running', 'stopping']);
const receiptRank = { delivered: 1, failed: 2, seen: 3 };
const receiptLabel = { queued: 'Not sent', sent: 'Sent', delayed: 'Sent · retrying', blocked: 'Send failed', delivered: 'Delivered', seen: 'Seen', failed: 'Dot could not accept' };
const glyphs = {
  dot: '<circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/><path d="M18.6 15.6a7.5 7.5 0 1 0-3 3"/><circle cx="19" cy="18.5" r="1.15" fill="currentColor" stroke="none"/>',
  attach: '<path d="m8 12 5.4-5.4a3 3 0 0 1 4.2 4.2l-7.4 7.4a4.5 4.5 0 0 1-6.4-6.4L12.2 3"/>',
  microphone: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21m-3 0h6"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
  keepWorking: '<rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><path class="talk-keep-check" d="m7.5 12 3 3 6-6"/>',
  files: '<path d="M7 7h10l3 3v9H4V9a2 2 0 0 1 2-2h1Zm3 4h4m-4 4h6M7 7V5h10v2"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  down: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
  file: '<path d="M13 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9Zm0 0v6h6m-9 5h4m-4 3h5"/>',
  note: '<path d="M12 6v6m0 4h.01"/><circle cx="12" cy="12" r="9"/>'
};

function element(tag, classes, text) {
  const node = document.createElement(tag);
  if (classes) node.className = classes;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.65');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = glyphs[name];
  return svg;
}

function button(label, glyph, classes = '') {
  const node = element('button', 'talk-button ' + classes);
  node.type = 'button';
  if (glyph) node.append(icon(glyph));
  if (classes.includes('talk-icon-button')) {
    node.setAttribute('aria-label', label);
    node.title = label;
  } else {
    node.append(element('span', '', label));
  }
  return node;
}

function talkPath(board) {
  return '/boards/' + encodeURIComponent(board) + '/talk';
}

function primaryConversationRequest(owner, action, options) {
  if (owner.dotId !== primaryDot) return dotRequest(owner.id, owner.dotId, action, options);
  return workerRequest(talkPath(owner.id) + (action ? '/' + action : ''), options);
}

function workState(value) {
  return typeof value?.enabled === 'boolean' ? value : null;
}

function manifest(board, attachment, shared) {
  const file = typeof attachment === 'string' ? { id: attachment } : attachment;
  if (!file?.id) return null;
  try {
    return {
      ...file, name: file.name || 'Attachment',
      url: fileDownloadUrl(board, file.id, shared), preview_url: filePreviewUrl(board, file.id, shared)
    };
  } catch {
    return null;
  }
}

function translateError(error, fallback) {
  if (error.status === 401 || error.status === 403) return 'Sign in to the Board, then try again.';
  if (!navigator.onLine) return 'You’re offline. Reconnect to the internet and try again.';
  if (error.name === 'TimeoutError') return 'The Board took too long to respond. Try again.';
  if (error.status === 429) return 'The Board is busy. Wait a moment and try again.';
  if (error.status === 413) return 'This is too large to send. Try a smaller file or message.';
  if (error.message && error.status >= 400 && error.status < 500 &&
      error.message !== 'Workers could not be reached.') return error.message;
  return fallback;
}

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function persist(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function timeOf(created) {
  const time = typeof created === 'number' ? (created < 1e12 ? created * 1000 : created) : Date.parse(created);
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : 0;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function visibleMessageText(message) {
  return message.role === 'user' ? withoutWebDevContext(withoutTaskAcknowledgment(message.text)) : message.text;
}

export function initTalk({ boardId, onError, workflow = () => '', publishPreview, webDevEnabled, transport, peopleTransport, accountUsageTransport, storageScope, dotTransport, singleDot = false, voiceEnabled = true, prepareBoard, openRootWithContext }) {
  const root = document.getElementById('talk-view');
  if (!root) return { setBoard() {}, refresh() {}, dispose() {} };
  const conversationRequest = transport || primaryConversationRequest;
  const sharedFiles = Boolean(transport);
  const attachmentFile = (board, attachment) => manifest(board, attachment, sharedFiles);
  const rootName = 'Dot';

  const listeners = new AbortController();
  const states = new Map();
  const rows = new Map();
  let state;
  let boardKey;
  let timer;
  let request;
  let hasView = !root.hidden;
  let disposed = false;
  let composing = false;
  let dragDepth = 0;
  let rich;
  let artifacts;
  let modulesStarted = false;
  let renderDeferred = false;

  const shell = element('div', 'talk-shell');
  const files = button('Files', 'files', 'talk-icon-button talk-files');
  const fileCount = element('span', 'talk-file-count');
  fileCount.setAttribute('aria-hidden', 'true');
  files.append(fileCount);
  files.setAttribute('aria-haspopup', 'dialog');
  files.setAttribute('aria-controls', 'talk-files-gallery');
  files.hidden = !hasView;
  document.body.append(files);

  const stop = button('Stop ' + rootName, 'stop', 'talk-icon-button talk-stop');
  const workToggle = button('Keep working', 'keepWorking', 'talk-icon-button talk-work-switch');
  const workStatus = element('span', 'sr-only');
  workStatus.id = 'talk-work-status';
  const workReason = element('span', 'sr-only');
  workReason.id = 'talk-work-reason';
  workToggle.setAttribute('aria-describedby', [workStatus.id, workReason.id].join(' '));

  const viewportFrame = element('div', 'talk-viewport-frame');
  const viewport = element('div', 'talk-viewport');
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', 'Conversation');
  const timeline = element('ol', 'talk-timeline');
  timeline.setAttribute('role', 'list');
  timeline.setAttribute('aria-label', 'Messages');
  const empty = element('div', 'talk-empty');
  const emptyTitle = element('h2', 'talk-empty-title', 'Talk to ' + rootName);
  const emptyCopy = element('p', 'talk-empty-copy');
  const prompts = element('div', 'talk-prompts');
  for (const prompt of ['Catch me up on this board', 'What are the agents working on?', ...(openRootWithContext ? ['List Dots'] : [])]) {
    const suggestion = button(prompt, null, 'talk-suggestion');
    listen(suggestion, 'click', () => addToDraft(prompt));
    prompts.append(suggestion);
  }
  empty.append(emptyTitle, emptyCopy, prompts);
  viewport.append(empty, timeline);
  const latest = button('Jump to latest message', 'down', 'talk-icon-button talk-latest');
  latest.hidden = true;
  viewportFrame.append(viewport, latest);

  const footer = element('footer', 'talk-footer');
  const notice = element('div', 'talk-notice');
  notice.hidden = true;
  const noticeText = element('span');
  noticeText.setAttribute('role', 'status');
  const reconnect = button('Check connection', null, 'talk-text-button');
  notice.append(noticeText, reconnect);
  const form = element('form', 'talk-form');
  form.setAttribute('aria-label', 'Talk to ' + rootName);
  const tray = element('ul', 'talk-tray');
  tray.setAttribute('aria-label', 'Attachments to send');
  const working = element('p', 'talk-running');
  working.setAttribute('role', 'status');
  working.hidden = true;
  const textarea = element('textarea', 'talk-input');
  textarea.rows = 1;
  textarea.placeholder = 'Message ' + rootName;
  textarea.setAttribute('aria-label', 'Message ' + rootName);
  textarea.setAttribute('aria-describedby', 'talk-composer-help');
  const controls = element('div', 'talk-controls');
  const attach = button('Attach files', 'attach', 'talk-icon-button talk-attach');
  const picker = element('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.hidden = true;
  const composerHelp = 'Enter to send · Shift+Enter for a new line';
  const help = element('p', 'talk-composer-help', composerHelp);
  help.id = 'talk-composer-help';
  const send = button('Send message', 'send', 'talk-icon-button talk-send');
  send.type = 'submit';
  const voiceButton = voiceEnabled ? button('Voice', 'microphone', 'talk-voice') : null;
  voiceButton?.setAttribute('aria-label', 'Voice');
  voiceButton?.setAttribute('aria-pressed', 'false');
  const accountUsage = talkAccountUsage(accountUsageTransport);
  const composeActions = element('div', 'talk-compose-actions');
  if (voiceButton) composeActions.append(voiceButton);
  const handoff = openRootWithContext && button('Continue in Root terminal', 'terminal', 'talk-icon-button');
  if (handoff) {
    composeActions.append(handoff);
    listen(handoff, 'click', () => { void continueInTerminal(); });
  }
  composeActions.append(workToggle, accountUsage.strip, stop, send);
  controls.append(attach, picker, help, composeActions, accountUsage.details);
  const dropTarget = element('div', 'talk-drop-target', 'Drop files to attach');
  dropTarget.hidden = true;
  dropTarget.setAttribute('aria-hidden', 'true');
  form.append(tray, working, textarea, controls, dropTarget, workStatus, workReason);
  footer.append(notice, form);

  const gallery = element('dialog', 'talk-gallery');
  gallery.id = 'talk-files-gallery';
  gallery.setAttribute('aria-labelledby', 'talk-gallery-title');
  const galleryHeader = element('header', 'talk-gallery-header');
  const galleryTitle = element('h2', '', 'Files in this conversation');
  galleryTitle.id = 'talk-gallery-title';
  const galleryClose = button('Close files', 'close', 'talk-icon-button');
  galleryHeader.append(galleryTitle, galleryClose);
  const galleryBody = element('div', 'talk-gallery-body');
  gallery.append(galleryHeader, galleryBody);
  const announcements = element('div', 'sr-only');
  announcements.setAttribute('role', 'status');
  announcements.setAttribute('aria-atomic', 'true');
  shell.append(viewportFrame, footer, gallery, announcements);
  root.replaceChildren(shell);
  const dots = createDotManager(root, setConversation, report, { singleDot, transport:dotTransport });
  const people = createPeopleChat(root, peopleTransport, prepareBoard);

  const voice = voiceButton && talkVoice({
    onState(active, status) {
      const wasActive = voiceButton.getAttribute('aria-pressed') === 'true';
      voiceButton.setAttribute('aria-pressed', String(active));
      controls.toggleAttribute('data-voice-active', active);
      help.textContent = status || composerHelp;
      if (active !== wasActive) announce(active ? 'Voice on.' : 'Voice off.');
    },
    onTranscript(text) {
      if (isActive() && state.capabilities.send !== false) queueMessage(state, text, [], false);
    },
    onError: report,
  });

  function listen(target, name, handler) {
    target.addEventListener(name, handler, { signal: listeners.signal });
  }

  function isActive() {
    return !disposed && hasView && !root.hidden && !document.hidden && Boolean(state);
  }

  function announce(message) {
    if (announcements.textContent !== message) announcements.textContent = message;
  }

  function report(message) {
    onError?.(message);
    announce(message);
  }

  function loadModules() {
    if (modulesStarted) return;
    modulesStarted = true;
    import('./talk-rich-text.mjs').then(module => {
      rich = module;
      if (isActive()) renderMessages();
    }).catch(() => {});
    import('./talk-artifacts.mjs').then(module => {
      artifacts = module;
      if (isActive()) {
        renderMessages();
        renderGallery();
      }
    }).catch(() => {});
  }

  function boardState(id, dot) {
    const conversation = dot.id === primaryDot ? id : id + '/' + dot.id;
    const scope = storageScope ? conversation + '/' + storageScope() : conversation;
    if (states.has(scope)) return states.get(scope);
    const key = storagePrefix + encodeURIComponent(scope) + ':';
    const draft = readJson(key + 'draft', {});
    const owner = {
      id, dotId: dot.id, name: dot.name, key, draft: typeof draft.text === 'string' ? draft.text : '',
      tray: (Array.isArray(draft.files) ? draft.files : []).map(file => attachmentFile(id, file))
        .filter(Boolean).map(file => ({ file, status: 'ready' })),
      knownFiles: new Map(), messages: new Map(), pending: new Map(),
      dot: {}, work: null, controlRevision: 0, capabilities: transport ? { files: false, send: false } : {},
      fetched: false, connection: '', draftError: '', scroll: 0, pinned: true
    };
    states.set(scope, owner);
    readOutbox(owner);
    return owner;
  }

  function saveDraft(owner) {
    const ready = owner.tray.filter(row => row.status === 'ready').map(row => row.file);
    const value = owner.draft || ready.length ? { text: owner.draft, files: ready } : undefined;
    const saved = persist(owner.key + 'draft', value);
    owner.draftError = saved ? '' : 'This browser couldn’t save your draft. It will stay here while this page is open.';
    if (owner === state) renderStatus();
  }

  function readOutbox(owner) {
    const prefix = owner.key + 'outbox:';
    try {
      const persisted = new Map();
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const item = readJson(key, null);
        if (item?.client_id && Array.isArray(item.attachments) && typeof item.text === 'string') {
          const attachments = item.attachments.map(file => attachmentFile(owner.id, file)).filter(Boolean);
          if (attachments.length !== item.attachments.length) continue;
          if (item.status === 'sent' && owner.sending !== item.client_id) {
            item.status = 'delayed';
            item.error = 'Waiting for the Board to confirm delivery. You can retry this message.';
          }
          persisted.set(item.client_id, { ...item, attachments });
        }
      }
      for (const [id, item] of owner.pending) {
        if (!persisted.has(id) && owner.sending === id) persisted.set(id, item);
      }
      owner.pending = persisted;
    } catch {
      // The in-memory copy stays available if browser storage becomes inaccessible.
    }
  }

  function writePending(owner, item) {
    if (!persist(owner.key + 'outbox:' + item.client_id, item)) return false;
    owner.pending.set(item.client_id, item);
    return true;
  }

  function clearPending(owner, id) {
    owner.pending.delete(id);
    persist(owner.key + 'outbox:' + id);
  }

  function knownFile(owner, attachment) {
    const file = attachmentFile(owner.id, attachment);
    if (!file) return null;
    const previous = owner.knownFiles.get(file.id);
    if (previous && typeof attachment === 'string') return previous;
    const merged = { ...previous, ...file };
    owner.knownFiles.set(file.id, merged);
    return merged;
  }

  function mergeMessage(owner, incoming) {
    if (!incoming?.id || !['user', 'assistant', 'activity'].includes(incoming.role)) return;
    if (incoming.role === 'activity' && incoming.text === 'Dot used a tool.') return;
    const key = messageKey(incoming);
    const previous = owner.messages.get(key);
    const hasReceipt = Object.hasOwn(receiptRank, incoming.status);
    const status = hasReceipt && (receiptRank[incoming.status] >= (receiptRank[previous?.status] || 0))
      ? incoming.status : previous?.status;
    const clientId = incoming.client_id;
    const pending = incoming.role === 'user' ? owner.pending.get(clientId) : null;
    const attachments = Array.isArray(incoming.attachments) ? incoming.attachments : [];
    for (const file of pending?.attachments ?? []) knownFile(owner, file);
    owner.messages.set(key, {
      ...previous, ...incoming, status,
      attachments: attachments.length ? attachments.map(file => knownFile(owner, file)).filter(Boolean)
        : previous?.attachments ?? pending?.attachments ?? []
    });
    if (incoming.role === 'user' && hasReceipt && owner.pending.has(clientId)) clearPending(owner, clientId);
  }

  function messageKey(message) {
    return message.role === 'user' && message.client_id ? 'client:' + message.client_id : 'server:' + message.id;
  }

  function messagesFor(owner) {
    const list = [...owner.messages.values()];
    for (const item of owner.pending.values()) {
      if (owner.messages.has('client:' + item.client_id)) continue;
      list.push({ ...item, role: 'user', local: true });
    }
    return list.sort((a, b) => timeOf(a.created) - timeOf(b.created));
  }

  function pollDelay() {
    const active = activeDot.has(state.dot.status) || state.work?.status === 'running';
    return active || state.sending || state.pending.size && !state.connection ? 1000 : 3000;
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (isActive()) timer = setTimeout(() => { void refresh(); }, delay);
  }

  async function refresh({ allowHidden = false } = {}) {
    if (!isActive() && (!allowHidden || !state || disposed)) return;
    if (request) return request.job;
    clearTimeout(timer);
    const owner = state;
    const controlRevision = owner.controlRevision;
    const controller = new AbortController();
    const current = { controller };
    request = current;
    current.job = (async () => {
      try {
        const data = await conversationRequest(owner, null, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
        });
        if (controller.signal.aborted || disposed) return;
        const known = owner.messages.size;
        for (const message of Array.isArray(data.messages) ? data.messages : []) {
          const newReply = message?.role === 'assistant' && message.id &&
            !owner.messages.has(messageKey(message)) && owner.fetched && state === owner && isActive();
          mergeMessage(owner, message);
          if (newReply) voice?.reply(message.text);
        }
        if (owner.controlRevision === controlRevision && !owner.stopPending && !owner.workPending) {
          owner.dot = data.dot || {};
          if (state === owner) dots.setPrimaryStatus(owner.dot.status);
          owner.work = workState(data.work);
        }
        owner.capabilities = data.capabilities || {};
        owner.connection = '';
        if (owner.fetched && isActive() && state === owner && owner.messages.size > known) {
          const last = messagesFor(owner).at(-1);
          if (last?.role === 'assistant') announce('Dot replied.');
        }
        owner.fetched = true;
      } catch (error) {
        if (!controller.signal.aborted) {
          owner.connection = translateError(error, 'Can’t reach this conversation. Check the connection to try again.');
        }
      } finally {
        if (request === current) request = undefined;
        if (state === owner && isActive() && !controller.signal.aborted) {
          renderStatus();
          renderComposer();
          renderMessages();
          void sendPending(owner);
          schedule(owner.controlRevision === controlRevision ? pollDelay() : 0);
        }
      }
    })();
    return current.job;
  }

  async function continueInTerminal(useContext = openRootWithContext) {
    const id = boardId();
    if (!id || !useContext) return;
    if (!state) await dots.refresh();
    const owner = state;
    if (!owner || owner.id !== id || boardId() !== id) return;
    await refresh({ allowHidden: true });
    if (state !== owner || boardId() !== id || disposed) return;
    if (!owner.fetched || owner.connection) {
      report('Could not load Talk context. Try opening Root again.');
      return;
    }
    const messages = messagesFor(owner)
      .filter(message => !message.local && ['user', 'assistant'].includes(message.role))
      .slice(-12)
      .map(message => ({
        author: message.role === 'user' ? 'You' : owner.name,
        text: visibleMessageText(message),
        files: (message.attachments || []).map(file => file.name).filter(Boolean),
      }));
    return useContext({ boardId: id, name: owner.name, messages });
  }

  async function sendPending(owner) {
    if (!isActive() || owner !== state || owner.sending || !navigator.onLine) return;
    readOutbox(owner);
    const item = [...owner.pending.values()].sort((a, b) => a.created - b.created)
      .find(entry => entry.status !== 'blocked' && (entry.retryAt || 0) <= Date.now() &&
        !(entry.siteAnnotation && owner.capabilities.send === false));
    if (!item) return;

    if (owner.messages.has('client:' + item.client_id)) {
      clearPending(owner, item.client_id);
      renderMessages();
      return;
    }
    owner.sending = item.client_id;
    const started = {
      ...item, attempts: (item.attempts || 0) + 1, status: 'sent', error: '',
      retryAt: Date.now() + 30000
    };

    try {
      const text = !transport && owner.dotId !== primaryDot
        ? await extraDotRequest(owner.id, item.text, maxMessageCharacters)
        : item.text;
      if ([...text].length > maxMessageCharacters) {
        throw Object.assign(new Error('Shorten this message to fit the current Board workflow.'), { status: 413 });
      }
      await prepareBoard?.(owner.id);
      const delivery = conversationRequest(owner, 'messages', {
        data: { client_id: item.client_id, text, attachments: item.attachments.map(file => file.id), ...(item.team && { team: item.team }) },
        signal: AbortSignal.timeout(18000)
      });
      owner.pending.set(item.client_id, started);
      writePending(owner, started);
      if (owner === state) renderMessages();
      const response = await delivery;
      const message = response?.message;
      if (!message?.id || message.role !== 'user' || message.client_id !== item.client_id ||
          !Object.hasOwn(receiptRank, message.status)) {
        throw new Error('The Board couldn’t confirm delivery.');
      }
      mergeMessage(owner, message);
      const acknowledgment = response.acknowledgment;
      if (['assistant', 'activity'].includes(acknowledgment?.role)) mergeMessage(owner, acknowledgment);
      if (owner === state && isActive() && message.status !== 'failed') {
        announce(acknowledgment?.text || (message.status === 'seen' ? 'Dot saw your message.' : 'Message delivered.'));
      }
    } catch (error) {
      if (!owner.messages.has('client:' + item.client_id) && owner.pending.has(item.client_id)) {
        const reconnectingStudio = item.siteAnnotation && error.status === 409 &&
          ['Connect ChatGPT in Integrations before sending.', 'ChatGPT is being unlinked from this Board.'].includes(error.message);
        const blocked = error.status >= 400 && error.status < 500 &&
          ![408, 425, 429].includes(error.status) && !reconnectingStudio;
        const retryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(started.attempts, 5));
        const retry = {
          ...started, retryAt, status: blocked ? 'blocked' : 'delayed', errorStatus: error.status,
          error: translateError(error, 'The Board couldn’t confirm delivery. You can retry this message.')
        };
        owner.pending.set(item.client_id, retry);
        if (readJson(owner.key + 'outbox:' + item.client_id, null)) writePending(owner, retry);
        if (owner === state && isActive()) announce(retry.error);
      }
    } finally {
      owner.sending = null;
      if (owner === state && isActive()) {
        renderMessages();
        schedule(250);
      }
    }
  }

  function retryMessage(id) {
    const owner = state;
    const item = owner?.pending.get(id);
    if (!item || owner.sending === id) return;
    if (!writePending(owner, { ...item, status: item.attempts ? 'sent' : 'queued', error: '', retryAt: 0 })) {
      report('This browser couldn’t save the retry. Allow site storage, then try again.');
      return;
    }
    renderMessages();
    void sendPending(owner);
  }

  function editMessage(id) {
    const owner = state;
    const item = owner?.pending.get(id);
    if (!item || owner.sending === id || ![400, 413, 422].includes(item.errorStatus)) return;
    for (const file of item.attachments) {
      if (!owner.tray.some(row => row.file?.id === file.id)) owner.tray.push({ file, status: 'ready' });
    }
    if (item.text) addToDraft(withoutWebDevContext(withoutTaskAcknowledgment(item.text)));
    else saveDraft(owner);
    if (!owner.draftError) clearPending(owner, id);
    renderTray();
    renderMessages();
    textarea.focus();
  }

  function renderStatus() {
    const status = state?.dot.status;
    const statusText = {
      queued: 'Getting ready\u2026', running: 'Working\u2026', stopping: 'Stopping\u2026',
      failed: 'Needs attention', unavailable: 'Unavailable'
    };
    const detail = statusText[status] || (state?.work?.enabled && state.work.status === 'needs_attention' ? 'Needs attention' : '');
    if (working.textContent !== detail) working.textContent = detail;
    working.hidden = !detail;
    stop.hidden = !activeDot.has(status) && !state?.work?.enabled;
    stop.disabled = status === 'stopping' || Boolean(state?.stopPending || state?.workPending);
    renderWorkStatus();
    files.disabled = !state || !state.fetched && !rows.size;
    if (handoff) handoff.disabled = !state;
    attach.disabled = !state || state.capabilities.files === false;
    attach.title = state?.capabilities.files === false ? 'Attachments are currently unavailable' : 'Attach files';
    const message = state?.connection || state?.draftError || state?.capabilities.reason || '';
    notice.hidden = !message;
    reconnect.hidden = !state?.connection;
    if (noticeText.textContent !== message) noticeText.textContent = message;
  }

  function renderWorkStatus() {
    const work = state?.work;
    const pending = Boolean(state?.workPending || state?.stopPending);
    const busy = work?.enabled && work.status === 'running';
    const attention = work?.enabled && work.status === 'needs_attention';
    const role = work ? 'switch' : 'button';
    const disabled = String(!work || pending);
    if (workToggle.getAttribute('role') !== role) workToggle.setAttribute('role', role);
    if (workToggle.getAttribute('aria-disabled') !== disabled) workToggle.setAttribute('aria-disabled', disabled);
    if (work) {
      const checked = String(work.enabled);
      if (workToggle.getAttribute('aria-checked') !== checked) workToggle.setAttribute('aria-checked', checked);
    } else {
      workToggle.removeAttribute('aria-checked');
    }
    workToggle.dataset.phase = attention ? 'attention' : busy ? 'busy' : 'idle';
    let status = 'Continue this mission';
    if (!state) status = 'Choose a board';
    else if (!work) status = state.fetched || state.connection ? 'Unavailable' : 'Checking setting…';
    else if (state.stopPending) status = 'Stopping…';
    else if (state.workPending) status = 'Saving…';
    else if (attention) status = 'Needs attention';
    else if (busy) status = 'Working on this mission';
    else if (work.enabled) {
      const nextAt = timeOf(work.next_at);
      if (work.status === 'scheduled' && nextAt) status = 'Next step at ' + clockFormat.format(nextAt);
      else if (work.status === 'scheduled') status = 'Next step scheduled';
      else if (work.status === 'waiting') status = 'Waiting for an agent';
      else status = 'Idle';
    }
    if (workStatus.textContent !== status) workStatus.textContent = status;
    const reason = attention && typeof work.reason === 'string' ? work.reason : '';
    if (workReason.textContent !== reason) workReason.textContent = reason;
    workToggle.title = reason || (work ? 'Keep working: ' + (work.enabled ? 'On' : 'Off') : 'Keep working');
  }

  function nearBottom() {
    return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48;
  }

  function rememberScroll() {
    if (!state || root.hidden || !viewport.clientHeight) return;
    state.scroll = viewport.scrollTop;
    state.pinned = nearBottom();
    latest.hidden = state.pinned || !rows.size;
  }

  function selectedInside(node) {
    const selection = document.getSelection();
    return Boolean(selection && !selection.isCollapsed && selection.rangeCount &&
      selection.getRangeAt(0).intersectsNode(node));
  }

  function renderMessages({ restore = false } = {}) {
    root.dispatchEvent(new Event('board:aerofy-design-change'));
    renderDeferred = false;
    const owner = state;
    const pinned = restore ? owner?.pinned : nearBottom();
    const anchored = restore || pinned ? null : [...timeline.children].find(node =>
      node.offsetTop + node.offsetHeight > viewport.scrollTop);
    const position = anchored?.offsetTop;
    const list = owner ? messagesFor(owner) : [];
    const keys = new Set(list.map(messageKey));
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;
      row.node.remove();
      rows.delete(key);
    }
    let cursor = timeline.firstElementChild;
    for (const message of list) {
      const key = messageKey(message);
      let row = rows.get(key);
      if (!row) {
        row = createMessage(message);
        rows.set(key, row);
      }
      updateMessage(row, message, owner);
      if (row.node === cursor) cursor = cursor.nextElementSibling;
      else timeline.insertBefore(row.node, cursor);
    }
    empty.hidden = list.length > 0;
    timeline.hidden = !list.length;
    const showPrompts = Boolean(owner?.fetched && !owner.connection);
    prompts.hidden = !showPrompts;
    emptyTitle.textContent = showPrompts ? 'Talk to ' + owner.name : owner?.connection ? 'Conversation unavailable'
      : owner ? 'Opening Talk' : 'Choose a Dot';
    emptyCopy.textContent = showPrompts ? 'Ask about this board, check in with an agent, or share a file.'
      : owner?.connection ? 'Check the connection below to open this conversation.'
        : owner ? 'Loading this board’s conversation…' : 'Add a Dot or reopen a previous conversation.';
    fileCount.textContent = owner ? String(conversationFiles(owner).length) : '';
    fileCount.hidden = !Number(fileCount.textContent);
    const selection = selectedInside(timeline);
    if (pinned && !selection) viewport.scrollTop = viewport.scrollHeight;
    else if (restore) viewport.scrollTop = owner?.scroll || 0;
    else if (anchored?.isConnected && anchored.offsetTop !== position) viewport.scrollTop += anchored.offsetTop - position;
    rememberScroll();
    renderGallery();
  }

  function createMessage(message) {
    const node = element('li', 'talk-message talk-message-' + message.role);
    const article = element('article', 'talk-message-content');
    const heading = element('header', 'talk-message-heading');
    const who = element('span', 'talk-message-author', { user: 'You', assistant: 'Dot', activity: 'Board activity' }[message.role]);
    const stamp = element('time', 'talk-message-time');
    heading.append(who, stamp);
    const body = element('div', 'talk-message-body');
    const meta = element('div', 'talk-message-meta');
    const receipt = element('span', 'talk-receipt');
    const error = element('span', 'talk-message-error');
    const retry = button('Retry', null, 'talk-text-button talk-retry');
    listen(retry, 'click', () => retryMessage(message.client_id));
    const edit = button('Edit draft', null, 'talk-text-button talk-edit');
    listen(edit, 'click', () => editMessage(message.client_id));
    meta.append(receipt, error, retry, edit);
    article.append(heading, body, meta);
    if (message.role !== 'user') {
      const mark = element('div', 'talk-message-mark');
      mark.append(icon(message.role === 'assistant' ? 'dot' : 'note'));
      node.append(mark);
    }
    node.append(article);
    return { node, stamp, body, meta, receipt, error, retry, edit, who };
  }

  function updateMessage(row, message, owner) {
    if (message.role === 'assistant') row.who.textContent = owner.name;
    const time = timeOf(message.created);
    if (time && row.stamp.dataset.time !== String(time)) {
      row.stamp.dataset.time = String(time);
      row.stamp.dateTime = new Date(time).toISOString();
      row.stamp.textContent = clockFormat.format(time);
      row.stamp.title = dateFormat.format(time);
    }
    const richMessage = message.role !== 'user' && Boolean(rich);
    const attached = message.attachments || [];
    const text = visibleMessageText(message);
    const bodyKey = JSON.stringify([text, attached, richMessage, Boolean(artifacts)]);
    if (row.bodyKey !== bodyKey && selectedInside(row.body)) {
      renderDeferred = true;
    } else if (row.bodyKey !== bodyKey) {
      row.bodyKey = bodyKey;
      const content = [];
      if (text) {
        if (richMessage) {
          content.push(rich.renderRichText(text, {
            boardId: owner.id, messageId: message.id, files: attached,
            onArtifact: file => preview(owner, file),
            onAsk: value => { if (state === owner) addToDraft(value); }
          }));
        } else {
          content.push(element('p', 'talk-plain-text', text));
        }
      }
      if (attached.length) {
        const cards = element('div', 'talk-message-files');
        for (const file of attached) cards.append(fileCard(owner, file));
        content.push(cards);
      }
      row.body.replaceChildren(...content);
    }
    const status = message.status;
    const label = message.role === 'user' ? receiptLabel[status] || '' : '';
    const error = message.error || '';
    if (row.receipt.textContent !== label) row.receipt.textContent = label;
    if (row.error.textContent !== error) row.error.textContent = error;
    row.receipt.dataset.status = status || '';
    row.retry.hidden = !message.local || !['delayed', 'blocked'].includes(status);
    row.edit.hidden = !message.local || status !== 'blocked' || ![400, 413, 422].includes(message.errorStatus);
    row.meta.hidden = !label && !error && row.retry.hidden && row.edit.hidden;
  }

  function conversationFiles(owner) {
    const all = new Map();
    for (const message of messagesFor(owner)) {
      for (const attachment of message.attachments ?? []) {
        const file = typeof attachment === 'string' ? owner.knownFiles.get(attachment) : attachment;
        if (file?.id) all.set(file.id, file);
      }
    }
    return [...all.values()].reverse();
  }

  function fileCard(owner, file) {
    if (artifacts) return artifacts.artifactCard(file, {
      boardId: owner.id,
      onOpen: (attachment, options) => preview(owner, attachment, options?.trigger)
    });
    const fallback = element('a', 'talk-fallback-file', file.name);
    fallback.href = manifest(owner.id, file).url;
    fallback.download = '';
    return fallback;
  }

  function renderGallery() {
    if (!gallery.open || !state) return;
    const owner = state;
    const all = conversationFiles(owner);
    const key = JSON.stringify([owner.id, all, Boolean(artifacts)]);
    if (galleryBody.dataset.files === key) return;
    galleryBody.dataset.files = key;
    galleryBody.replaceChildren(...(all.length ? all.map(file => fileCard(owner, file))
      : [element('p', 'talk-gallery-empty', 'Files you and Dot share will appear here.')]));
  }

  function preview(owner, file, trigger) {
    if (owner !== state || !isActive()) return;
    const fromGallery = gallery.open;
    if (fromGallery) gallery.close();
    if (!artifacts) return report('File previews are unavailable. You can still download the attachment.');
    artifacts.openArtifact(attachmentFile(owner.id, file), {
      boardId: owner.id, trigger: fromGallery ? files : trigger,
      onAsk: ({ file: source, selection } = {}) => {
        if (owner !== state) return;
        const attachment = attachmentFile(owner.id, source || file);
        if (attachment && !owner.tray.some(row => row.file?.id === attachment.id)) {
          if (owner.tray.length >= maxAttachments) {
            report('Remove a file before attaching another. You can send up to 20 files per message.');
            return;
          }
          owner.tray.push({ file: attachment, status: 'ready' });
          renderTray();
        }
        addToDraft(selection ? 'Help me understand this excerpt:\n\n' + selection : 'Help me understand this file.');
      }
    });
  }

  function isPreviewDeployment(owner) {
    return !owner.tray.length && webDevEnabled?.(owner.id) && isDeployCommand(owner.draft);
  }

  function renderComposer() {
    const pinned = isActive() && nearBottom() && !selectedInside(timeline);
    textarea.disabled = !state;
    if (voiceButton) voiceButton.disabled = !state || state.capabilities.send === false;
    send.disabled = !state || (!isPreviewDeployment(state) && (state.capabilities.send === false ||
      !state.draft.trim() && !state.tray.length || state.tray.some(row => row.status !== 'ready')));
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
    if (pinned) viewport.scrollTop = viewport.scrollHeight;
  }

  function renderTray() {
    const owner = state;
    tray.hidden = !owner?.tray.length;
    if (!owner) {
      tray.replaceChildren();
      renderComposer();
      return;
    }
    const nodes = owner.tray.map(row => {
      const name = row.file?.name || row.source.name;
      if (!row.node) {
        const node = element('li', 'talk-attachment');
        const symbol = icon('file');
        const info = element('div', 'talk-attachment-info');
        const label = element('span', 'talk-attachment-name', name);
        label.title = name;
        const detail = element('span', 'talk-attachment-detail');
        const progress = element('progress', 'talk-upload-progress');
        progress.max = 100;
        progress.setAttribute('aria-label', 'Uploading ' + name);
        info.append(label, detail, progress);
        const retry = button('Retry', null, 'talk-text-button');
        const remove = button('Remove ' + name, 'close', 'talk-icon-button talk-remove-attachment');
        listen(retry, 'click', () => {
          row.status = 'queued';
          renderTray();
          void uploadNext(owner);
        });
        listen(remove, 'click', () => {
          row.controller?.abort();
          owner.tray = owner.tray.filter(item => item !== row);
          saveDraft(owner);
          if (owner === state) {
            renderTray();
            textarea.focus();
          }
        });
        node.append(symbol, info, retry, remove);
        Object.assign(row, { node, detail, progress, retry });
      }
      row.node.dataset.status = row.status;
      row.detail.textContent = ({
        queued: 'Waiting to upload', uploading: 'Uploading…',
        failed: row.error || 'Upload failed', ready: 'Ready to send'
      })[row.status];
      row.progress.hidden = row.status !== 'uploading';
      row.progress.value = row.percent || 0;
      row.retry.hidden = row.status !== 'failed';
      return row.node;
    });
    for (const node of [...tray.children]) if (!nodes.includes(node)) node.remove();
    let cursor = tray.firstElementChild;
    for (const node of nodes) {
      if (node === cursor) cursor = cursor.nextElementSibling;
      else tray.insertBefore(node, cursor);
    }
    renderComposer();
  }

  async function uploadNext(owner) {
    if (owner.uploading || disposed) return;
    const row = owner.tray.find(item => item.status === 'queued');
    if (!row) return;
    owner.uploading = true;
    row.status = 'uploading';
    row.percent = 0;
    row.controller = new AbortController();
    if (owner === state) renderTray();
    try {
      if (!sharedFiles) row.clientId ??= crypto.randomUUID().replaceAll('-', '');
      const [file] = await uploadFiles({
        boardId: owner.id, files: [row.source], target: 'talk', signal: row.controller.signal, shared: sharedFiles,
        clientIds: [row.clientId],
        onProgress: ({ loaded, total }) => {
          if (total > 0) row.percent = Math.round(loaded / total * 100);
          if (row.progress) row.progress.value = row.percent;
        }
      });
      if (!owner.tray.includes(row) || disposed) return;
      row.file = knownFile(owner, file);
      if (!row.file) throw new Error('Upload did not return a file.');
      row.status = 'ready';
      row.source = null;
      saveDraft(owner);
    } catch (error) {
      if (!row.controller.signal.aborted) {
        row.status = 'failed';
        row.error = translateError(error, 'Couldn’t upload this file. Retry or remove it.');
        if (owner === state && isActive()) announce(row.error);
      }
    } finally {
      row.controller = null;
      owner.uploading = false;
      if (owner === state && !disposed) renderTray();
      void uploadNext(owner);
    }
  }

  function addFiles(fileList) {
    if (!state || !fileList.length) return;
    const owner = state;
    if (owner.capabilities.files === false) {
      report('Attachments are currently unavailable on this board.');
      return;
    }
    if (owner.tray.length + fileList.length > maxAttachments) {
      report('You can send up to 20 files per message. Choose fewer files or remove an attachment.');
      return;
    }
    for (const source of fileList) owner.tray.push({ source, status: 'queued' });
    renderTray();
    void uploadNext(owner);
  }

  function addToDraft(value) {
    if (!state) return;
    const text = typeof value === 'string' ? value : value?.text || value?.prompt;
    if (typeof text !== 'string' || !text.trim()) return;
    state.draft += (state.draft ? '\n\n' : '') + text;
    textarea.value = state.draft;
    saveDraft(state);
    renderComposer();
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function submit(event) {
    event.preventDefault();
    if (!state || composing || send.disabled) return;
    const command = transport || state.tray.length ? null : /^\/(fast|ultrafast|default)$/i.exec(state.draft.trim());
    if (command) {
      void setTalkSpeed(state, command[1].toLowerCase());
      return;
    }
    const owner = state;
    const original = owner.draft;
    if (publishPreview && isPreviewDeployment(owner)) {
      void publishPreview(owner.id, original).then(result => {
        if (result === null) { report('Open a Web Dev board to publish Live Preview.'); return; }
        if (!result || owner.draft !== original) return;
        owner.draft = '';
        saveDraft(owner);
        if (owner === state) {
          textarea.value = '';
          renderComposer();
        }
      }).catch(error => report(error.message));
      return;
    }
    queueMessage(owner, original, owner.tray.map(row => row.file), true);
  }

  async function setTalkSpeed(owner, speed) {
    if (owner.speedPending) return;
    owner.speedPending = true;
    const original = owner.draft;
    try {
      const result = owner.dotId === primaryDot
        ? await workerRequest('/boards/' + encodeURIComponent(owner.id) + '/agents/root-agent/settings', {
          data: { operation: 'talk_speed', speed }
        })
        : await dotRequest(owner.id, owner.dotId, 'speed', { data: { speed } });
      if (owner.draft === original) {
        owner.draft = '';
        saveDraft(owner);
        if (owner === state) textarea.value = '';
      }
      if (owner === state) {
        const label = { normal: 'Default', fast: 'Fast', ultrafast: 'Ultrafast' }[result.speed];
        announce(label + ' speed set for the ' + (result.effective === 'next_step' ? 'next step.' : 'next turn.'));
      }
    } catch (error) {
      if (owner === state) report(error.message);
    } finally {
      owner.speedPending = false;
      if (owner === state) renderComposer();
    }
  }

  function queueMessage(owner, text, attachments, clearDraft, designClientId, siteAnnotation = false) {
    text = workflow(owner.id) + text;
    if (!transport && owner.dotId !== primaryDot) text = withTaskAcknowledgment(text);
    if ([...text].length > maxMessageCharacters) {
      report('This message is longer than 16,000 characters. Shorten it or split it into two messages.');
      return;
    }
    if (!globalThis.crypto?.randomUUID) {
      report('Open the secure Board page to send a message.');
      return;
    }
    const clientId = designClientId || crypto.randomUUID();
    if (designClientId) {
      readOutbox(owner);
      if (owner.messages.has('client:' + clientId)) return true;
      const existing = owner.pending.get(clientId);
      if (existing) {
        if (siteAnnotation && existing.status === 'blocked') {
          if (!writePending(owner, { ...existing, siteAnnotation, status:'queued', error:'', retryAt:0 })) return false;
          renderMessages();
          void sendPending(owner);
        }
        return true;
      }
    }
    const item = {
      client_id: clientId, text, attachments,
      created: Date.now(), status: 'queued', retryAt: 0, attempts: 0,
      ...(siteAnnotation && { siteAnnotation })
    };
    if (!writePending(owner, item)) {
      report('This browser couldn’t save the message. Allow site storage, then try sending it again.');
      return;
    }
    if (clearDraft) {
      owner.draft = '';
      owner.tray = [];
      textarea.value = '';
      saveDraft(owner);
      renderTray();
    }
    renderMessages();
    viewport.scrollTop = viewport.scrollHeight;
    rememberScroll();
    if (!navigator.onLine) announce('Message saved to send when you’re back online.');
    void sendPending(owner);
    return true;
  }

  listen(root, 'board:aerofy-design', event => {
    const request = event.detail;
    const owner = state;
    if (!owner || owner.id !== request?.board) return;
    if (request.channel === 'site-annotations') {
      const key = owner.key + 'design-studio-annotations';
      if (request.action === 'status') {
        const delivery = Object.create(null);
        for (const id of request.parts || []) {
          const message = owner.messages.get('client:' + id);
          const pending = owner.pending.get(id);
          if (message?.status === 'delivered' || message?.status === 'seen') {
            delivery[id] = { status:message.status, deliveredAt:timeOf(message.created) };
          } else if (message?.status === 'failed') {
            delivery[id] = { status:'failed' };
          } else if (pending) {
            delivery[id] = { status:pending.status, error:pending.error || owner.capabilities.reason };
          }
        }
        request.result = { ok:true, scope:key, delivery };
      } else if (request.action === 'load') {
        request.result = { ok:true, code:readJson(key,undefined) };
      } else if (request.scope !== key) {
        request.result = { ok:false, error:'The Talk conversation changed. Reopen the comment.' };
      } else if (request.action === 'save') {
        request.result = { ok:persist(key,request.code) };
      } else if (request.action === 'send') {
        const queued = [];
        for (const part of request.parts) {
          if (queueMessage(owner,part.text,[],false,part.id,true)) queued.push(part.id);
        }
        request.result = { ok:queued.length === request.parts.length, queued };
      }
      return;
    }
    const designStorage = owner.key + 'aerofy-design-draft';
    if (request.action === 'save') {
      owner.designDraft = request.code;
      request.result = persist(designStorage, request.code)
        ? { ok: true }
        : { ok: false, error: 'This browser could not save the design after closing the board.' };
    } else if (request.action === 'load') {
      request.result = { ok: true, code: owner.designDraft ?? readJson(designStorage, undefined) };
    } else if (request.action === 'send' && isActive() && owner.capabilities.send !== false) {
      const queued = [];
      for (const part of request.parts) {
        if (queueMessage(owner, part.text, [], false, part.id)) queued.push(part.id);
        else break;
      }
      request.result = { ok: queued.length === request.parts.length, queued,
        error: queued.length < request.parts.length ? 'Talk could not save every message. The remaining comments are still saved.' : undefined };
    }
  });

  async function toggleWork() {
    const owner = state;
    if (!isActive() || !owner.work || owner.stopPending || owner.workPending) return;
    const enabled = !owner.work.enabled;
    owner.workPending = true;
    renderStatus();
    try {
      const result = await conversationRequest(owner, 'work', {
        data: { enabled }, signal: AbortSignal.timeout(12000)
      });
      const saved = workState(result?.work);
      if (!saved) throw new Error('The Board did not confirm the setting.');
      owner.work = saved;
      if (owner === state && isActive()) {
        if (saved.enabled === enabled) announce(enabled ? 'Keep working is on.' : 'Keep working is off.');
        else report('The Board kept the previous setting. Try again.');
      }
    } catch (error) {
      if (owner === state && isActive()) {
        report(translateError(error, 'Couldn’t confirm the Keep working setting. Check the connection and try again.'));
      }
    } finally {
      finishControl(owner, 'workPending');
    }
  }

  function finishControl(owner, pending) {
    owner[pending] = false;
    owner.controlRevision++;
    if (owner === state && isActive()) {
      renderStatus();
      schedule(0);
    }
  }

  async function stopDot() {
    const owner = state;
    if (!owner || stop.disabled || stop.hidden) return;
    owner.stopPending = true;
    renderStatus();
    try {
      const result = await conversationRequest(owner, 'stop', {
        data: {}, signal: AbortSignal.timeout(12000)
      });
      if (typeof result?.status === 'string') owner.dot = { ...owner.dot, status: result.status };
      const saved = workState(result?.work);
      if (saved) owner.work = saved;
      if (owner === state && isActive()) {
        if (saved && !saved.enabled) announce(result?.stopped ? 'Stop requested. Keep working is off.' : 'Keep working is off.');
        else announce(result?.stopped === false ? 'Dot has no active reply to stop.' : 'Stop requested for Dot.');
      }
    } catch (error) {
      if (owner === state && isActive()) report(translateError(error, 'Couldn’t stop Dot. Try again.'));
    } finally {
      finishControl(owner, 'stopPending');
    }
  }

  function pause() {
    voice?.stop();
    accountUsage.close();
    clearTimeout(timer);
    if (request) {
      request.controller.abort();
      request = undefined;
    }
    if (gallery.open) gallery.close();
    artifacts?.closeArtifact();
    dragDepth = 0;
    dropTarget.hidden = true;
  }

  function setBoard(id) {
    if (disposed) return;
    const value = typeof id === 'string' && id ? id : null;
    const key = value && storageScope ? value + '/' + storageScope() : value;
    if (key === boardKey) return;
    if (value && storageScope && boardKey?.startsWith(value + '/')) dots.setBoard(null);
    boardKey = key;
    dots.setBoard(value);
    people.setBoard(value);
  }

  function setConversation(id, dot) {
    if (disposed) return;
    if (id === state?.id && dot?.id === state?.dotId) {
      if (state && state.name !== dot.name) {
        state.name = dot.name;
        textarea.placeholder = 'Message ' + dot.name;
        renderMessages();
      }
      return;
    }
    rememberScroll();
    pause();
    composing = false;
    state = id && dot ? boardState(id, dot) : undefined;
    if (state) state.name = dot.name;
    textarea.placeholder = state ? 'Message ' + state.name : 'Choose a Dot';
    textarea.disabled = !state;
    rows.clear();
    timeline.replaceChildren();
    textarea.value = state?.draft || '';
    if (isActive()) activate();
    else {
      renderStatus();
      renderTray();
      renderMessages({ restore: true });
    }
  }

  function activate() {
    if (!isActive()) return;
    accountUsage.open(state.id);
    loadModules();
    readOutbox(state);
    renderStatus();
    renderTray();
    renderMessages({ restore: true });
    void refresh();
  }

  function viewChange(event) {
    people.setView(event.detail?.view === 'talk-view');
    const next = ['talk-view', 'web-preview-view'].includes(event.detail?.view);
    if (next === hasView) return;
    hasView = next;
    dots.setActive(next);
    files.hidden = !next;
    if (next) {
      const id = boardId();
      if (id !== state?.id) setBoard(id);
      else activate();
    } else {
      pause();
    }
  }

  function isFileDrag(event) {
    return state && Array.from(event.dataTransfer?.types ?? []).includes('Files');
  }

  listen(window, 'board:viewchange', viewChange);
  listen(document, 'board:viewchange', viewChange);
  listen(document, 'visibilitychange', () => { if (isActive()) activate(); else pause(); });
  listen(window, 'pagehide', pause);
  listen(window, 'online', () => {
    if (!isActive()) return;
    void refresh();
    void sendPending(state);
  });
  listen(window, 'storage', event => {
    if (!state || !event.key?.startsWith(state.key + 'outbox:')) return;
    readOutbox(state);
    if (isActive()) {
      renderMessages();
      schedule(0);
    }
  });
  listen(document, 'selectionchange', () => {
    if (renderDeferred && isActive() && !selectedInside(timeline)) renderMessages();
  });
  listen(viewport, 'scroll', rememberScroll);
  listen(latest, 'click', () => {
    viewport.scrollTop = viewport.scrollHeight;
    viewport.focus();
    rememberScroll();
  });
  listen(stop, 'click', () => { void stopDot(); });
  listen(workToggle, 'click', () => { void toggleWork(); });
  listen(files, 'click', () => {
    gallery.showModal();
    renderGallery();
  });
  listen(galleryClose, 'click', () => gallery.close());
  listen(gallery, 'click', event => {
    if (event.target === gallery) gallery.close();
  });
  listen(reconnect, 'click', () => { void refresh(); });
  if (voiceButton) listen(voiceButton, 'click', () => { if (isActive()) voice.toggle(); });
  listen(attach, 'click', () => picker.click());
  listen(picker, 'change', () => {
    addFiles(picker.files);
    picker.value = '';
  });
  listen(textarea, 'input', () => {
    if (!state) return;
    state.draft = textarea.value;
    saveDraft(state);
    renderComposer();
  });
  listen(textarea, 'compositionstart', () => { composing = true; });
  listen(textarea, 'compositionend', () => { composing = false; });
  listen(textarea, 'keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    if (!send.disabled && !event.repeat) form.requestSubmit();
  });
  listen(textarea, 'paste', event => {
    const incoming = event.clipboardData?.files;
    if (!incoming?.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    addFiles(incoming);
  });
  listen(root, 'dragenter', event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth++;
    dropTarget.hidden = false;
  });
  listen(root, 'dragover', event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  listen(root, 'dragleave', event => {
    if (!isFileDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    dropTarget.hidden = dragDepth === 0;
  });
  listen(root, 'drop', event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    dropTarget.hidden = true;
    addFiles(event.dataTransfer.files);
  });
  listen(form, 'submit', submit);

  setBoard(boardId());
  if (!state) {
    renderStatus();
    renderTray();
    renderMessages();
  }
  return {
    setBoard, refresh, continueInTerminal,
    dispose() {
      disposed = true;
      pause();
      listeners.abort();
      for (const owner of states.values()) {
        for (const row of owner.tray) row.controller?.abort();
      }
      dots.close();
      people.close();
      root.replaceChildren();
      files.remove();
    }
  };
}
