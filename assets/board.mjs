import { agentCardSize, applyChanges, cleanBoard, escapeHTML as esc, fieldKinds, id, isAgent, isRecord, labelFor, rootAgentId } from './model.mjs';
import { archiveWorkspace, createSync, fetchWorkspace, isSynced, joinBoard, listWorkspaces, registerWorkspace, renderedBoard } from './sync.mjs';
import { defaultInk, initCanvas } from './canvas.mjs';
import { contextSearch, keywordSearch, prepareContextSearch, searchDocuments } from './board-search.mjs';
import { hasTerminalSelection, openBoardView, setRootContextAction, setTerminalBoard, setTerminalFrame, showAgentTerminal, showDriverTerminal, showRootTerminalWithContext, showTerminalContextToCopy, useDriverTerminal } from './terminal.mjs';
import { createWebDev } from './web-dev.mjs?v=studio-comments';
import { createWorkerSync } from './worker-sync.mjs';
import { canCloseAgent, closeableWorkers, dashboardItems } from './worker-tree.mjs';
import { workerPath, workerRequest } from './worker-api.mjs';
import { createAgentSettings } from './agent-settings.mjs';
import { setAccountsBoard } from './local-accounts.mjs';
import { previewAgentTree } from './agent-tree-preview.mjs';
import { initTalk } from './talk.mjs?v=claude-dot-settings-20261224';
import { initDevices } from './connected-drivers.mjs';
import { driverTransport, googleBoardSignIn, openSharedWorkspace, sharedRequest, workspaceRoute } from './shared-workspace-api.mjs';
import { sharedIntegrations } from './shared-integrations.mjs?v=overview';
import { connectSubmissionsDatabase } from './submissions-db.mjs?v=integrations';
import { createController } from './controller.mjs';
import { initThemeCustomizer } from './theme-customizer.mjs';

const route = await workspaceRoute();
const isolatedMode = Boolean(route.workspace || route.catalogue);
if (!isolatedMode) await import('./multiagent-settings.mjs');

const $ = key => document.getElementById(key);
const storageKey = 'lambda.board.v1';
const itemForm = $('item-form');
const newForm = $('new-item-form');
const workspaceForm = $('workspace-form');
const boardsDrawer = $('boards-drawer');
const boardsToggle = $('show-boards');
const workspaceList = $('workspaces');
const boardQuery = $('board-query');
const searchStatus = $('board-search-status');
const searchModes = [...document.querySelectorAll('[data-search]')];
const rowMenu = $('board-row-menu');
const typesForm = $('types-form');
const shareForm = $('share-form');
const typeLabels = { text: 'Text', number: 'Number', date: 'Date', checkbox: 'Checkbox', url: 'URL', json: 'JSON' };
const histories = new Map();
let connection = false;
let storageAvailable = true;
let peers = [];
let inspectorId;
let placement;
let workspaceListMarkup;
let isolatedBoards = route.menu?.boards || [];
let scopedPrivateBoards = route.menu?.mainBoards || [];
let sharedStatus;
let drawingWrites = Promise.resolve();
let editingWorkspaceId;
let deletingWorkspaceId;
let rowMenuOpener;
let searchMode = 'keyword';
let searchVersion = 0;
let searchTimer;
let contextReady = false;
let fields = [];
let toastTimeout;

function seedRootAgent(board) {
  const { width: w, height: h } = agentCardSize;
  const root = { id: rootAgentId, kind: 'card', title: 'Root agent', x: -w / 2, y: -h / 2, w, h };
  return applyChanges(board, { items: [{ id: rootAgentId, create: true, patch: root }] });
}

function starter(name = 'Board') {
  return { id: id(), board: seedRootAgent(cleanBoard({ name })), pending: [] };
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (Array.isArray(saved?.workspaces) && saved.workspaces.length) {
      return {
        activeId: saved.activeId,
        agentSeeded: true,
        workspaces: saved.workspaces.map(record => {
          const board = cleanBoard(record.board);
          return {
            ...record,
            board: !saved.agentSeeded && !record.secret && !board.items.length ? seedRootAgent(board) : board,
            pending: Array.isArray(record.pending) ? record.pending : []
          };
        })
      };
    }
  } catch { storageAvailable = false; }
  const record = { ...starter(), id: 'drawing', placeholder: true };
  return { activeId: record.id, workspaces: [record], agentSeeded: true };
}

const state = isolatedMode ? {
  activeId: route.workspace || 'directory', workspaces: [{
    id: route.workspace || 'directory', board: cleanBoard({ name: 'Boards' }), revision: 0, pending: [],
  }],
} : load();
const registrations = new Map();
let indexLoading = false;
let directoryLoading = false;
let ready = false;
let closeable = new Set();
const closing = new Set();
let importClient = id();
try {
  if (!isolatedMode) {
    importClient = localStorage.getItem('lambda.board.import-client') || importClient;
    localStorage.setItem('lambda.board.import-client', importClient);
  }
} catch {}

const current = () => state.workspaces.find(record => record.id === state.activeId) || state.workspaces[0];
const devices = isolatedMode ? null : initDevices({ boardId: () => current().id });
const board = () => renderedBoard(current());

function save() {
  if (isolatedMode) {
    renderSave();
    return;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
    storageAvailable = true;
  } catch { storageAvailable = false; }
  renderSave();
}

function renderSave() {
  const record = current();
  const label = $('save-state');
  if (isolatedMode) {
    label.textContent = record.syncError || (record.pending.length ? 'Saving changes…' : 'All changes saved');
    label.classList.toggle('save-warn', Boolean(record.syncError));
    label.hidden = !sharedStatus;
    return;
  }
  label.classList.toggle('save-warn', Boolean(record.syncError || !storageAvailable));
  if (record.syncError) label.textContent = 'Sync needs attention';
  else if (!storageAvailable) label.textContent = 'Browser storage unavailable';
  else if (!record.site && !record.secret) label.textContent = 'Saved on this device';
  else if (!connection) label.textContent = 'Reconnects automatically';
  else if (record.pending?.length) label.textContent = 'Syncing changes…';
  else label.textContent = 'Shared · all changes saved';
  label.hidden = Boolean(!isSynced(record) && storageAvailable && !record.syncError);
  $('share-label').textContent = peers.length ? `Copy board link · ${peers.length + 1} online` : 'Copy board link';
}

function toast(message) {
  clearTimeout(toastTimeout);
  $('toast-text').textContent = message;
  $('toast').hidden = false;
  toastTimeout = setTimeout(() => { $('toast').hidden = true; }, 4300);
}

const agentControls = createAgentSettings({
  editable: !isolatedMode,
  local: !isolatedMode,
  canOpenTerminal: agent => !isolatedMode || canEditShared() && (agent.id === rootAgentId || Boolean(agent.values?.agent_run)),
  boardId: () => current().id,
  onApply: (id, values) => {
    const agent = board().items.find(item => item.id === id);
    if (agent) apply({ items: [{ id, patch: { values: { ...agent.values, ...values } } }] });
  },
  onOpenTerminal: (agentId, saved) => isolatedMode ? openSharedAgent(agentId) : showAgentTerminal(agentId, saved)
});

const webDev = route.catalogue ? null : createWebDev({
  open: () => openBoardView('web-dev-tab'),
  openTalk: () => openBoardView('talk-tab'),
  onError: toast,
  allowEnable: false,
  ...(isolatedMode && {
    canSendDesign: () => canEditShared(),
    openIntegrations: () => openBoardView('integrations-tab'),
    transport: (key, action, data, signal) =>
      sharedRequest(key + '/web-dev' + (action ? '/' + action : ''), data ?? undefined, signal),
    openOnSelect: false,
  }),
});
if (webDev) window.addEventListener('board:web-dev-select', webDev.choose);
const talk = route.catalogue ? null : initTalk({
  boardId: () => isolatedMode ? (sharedStatus ? route.workspace : null) : current().id,
  onError: toast, workflow: isolatedMode ? undefined : webDev.workflow, publishPreview: webDev.publishFromTalk, webDevEnabled: webDev.isEnabled,
  prepareBoard: isolatedMode ? undefined : persistTalkBoard,
  openRootWithContext: isolatedMode ? undefined : showRootTerminalWithContext,
  ...(isolatedMode && {
    transport: (owner, action, options = {}) => {
      const conversation = owner.dotId === 'primary' ? '/talk' : '/dots/' + encodeURIComponent(owner.dotId);
      return sharedRequest(owner.id + conversation + (action ? '/' + action : ''), options.data, options.signal);
    },
    dotTransport: (board, dot, action, options = {}) =>
      sharedRequest([board, 'dots', dot, action].filter(Boolean).join('/'), options.data, options.signal),
    peopleTransport: (key, query, data, signal) => sharedRequest(key + '/talk/people' + query, data, signal),
    accountUsageTransport: (key, signal) => sharedRequest(key + '/talk/usage', undefined, signal),
    storageScope: () => sharedStatus?.account || 'anonymous',
    voiceEnabled: false,
  }),
});
if (!isolatedMode) {
  setRootContextAction(() => talk.continueInTerminal());
  $('open-agent-terminals').hidden = false;
  for (const [key, action] of [['root-with-context', undefined], ['copy-terminal-context', showTerminalContextToCopy]]) {
    const button = $(key);
    button.hidden = false;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await talk.continueInTerminal(action); }
      finally { button.disabled = false; }
    });
  }
}

const canCloseDashboardAgent = item => !isolatedMode && canCloseAgent(item, closeable) && !closing.has(item.id);
const canEditShared = () => ['owner', 'admin', 'developer'].includes(sharedStatus?.role);
const canvas = initCanvas({
  canEdit: () => !isolatedMode || canEditShared(),
  onEdit: itemId => openInspector(itemId),
  onChange: changes => edit(changes),
  onSelect: (selection, open) => {
    if (open && selection.length === 1) {
      const item = board().items.find(item => item.id === selection[0]);
      if (isAgent(item)) agentControls.open(item);
      else openInspector(selection[0]);
    }
  },
  onAgentSettings: id => {
    const agent = board().items.find(item => item.id === id);
    if (!agent) return;
    agentControls.open(agent);
  },
  canClose: canCloseDashboardAgent,
  onCloseAgent: async id => {
    const record = current();
    const agent = board().items.find(item => item.id === id);
    if (!canCloseAgent(agent, closeable) || closing.has(id)) return;
    closing.add(id);
    try {
      const result = await workerRequest(workerPath(record.id, agent.values.agent_run, agent.values.agent_worker) + '/settings',
        { data: { operation: 'close_worker' } });
      if (current() !== record || !result.worker?.closed) return;
      const latest = board().items.find(item => item.id === id);
      if (latest) apply({ items: [{ id, patch: { values: { ...latest.values, agent_closed: true } } }] });
      $('canvas-stage').focus({ preventScroll: true });
      toast('Agent closed.');
    } catch (error) {
      if (current() === record) toast(error.message);
    } finally {
      closing.delete(id);
    }
  },
  onPlace: options => { if (!isolatedMode || canEditShared()) showNewItem(options); },
  onPresence: value => sync?.setPresence(value),
  onNotice: message => toast(message),
  onUndo: () => undo(),
  onRedo: () => redo()
});

const sync = isolatedMode ? null : createSync({
  onChange: record => {
    save();
    if (record.id === current().id) render();
    if (boardsDrawer.open) refreshSearch();
  },
  onPresence: value => {
    peers = value;
    canvas.peers(peers);
    renderSave();
  },
  onConnection: value => { connection = value; renderSave(); },
  onError: message => toast(message)
});

const workers = isolatedMode ? null : createWorkerSync({
  getBoard: board,
  onRoster: (workspace, runs) => {
    if (workspace !== current().id) return;
    const next = closeableWorkers(runs);
    if (next.size === closeable.size && [...next].every(worker => closeable.has(worker))) return;
    closeable = next;
    render();
  },
  onChanges: apply,
  onError: message => toast(message)
});

function openSharedAgent(agentId) {
  if (!canEditShared()) return;
  if (agentId === rootAgentId) return openSharedRoot();
  return showAgentTerminal(agentId);
}

function openSharedRoot() {
  if (!canEditShared()) return toast('Board developers can open the Root agent.');
  if (sharedStatus.rootAgent?.status !== 'ready') {
    openBoardView('integrations-tab');
    return toast('Connect ChatGPT on this Board to open the Root agent.');
  }
  return integrations.openCodex();
}

const submissionsDatabase = route.workspace ? connectSubmissionsDatabase({
  panel: $('submissions-db-view'), overview: $('integrations-overview'), launch: $('integrations-open-db'),
  board: route.workspace,
}) : null;
const boardController = route.workspace ? createController($('open-shared-controller'),route.workspace) : null;
const integrations = route.workspace ? sharedIntegrations({
  board: route.workspace, openTerminal: showDriverTerminal,
  openRoot: () => showAgentTerminal(rootAgentId),
  notify: toast, applyStatus: updateSharedWorkspace,
}) : null;

function acceptSharedDrawing(snapshot) {
  const record = current();
  if (snapshot.revision >= record.revision) {
    record.board = cleanBoard(snapshot.board);
    record.revision = snapshot.revision;
  }
  if (snapshot.opId) record.pending = record.pending.filter(operation => operation.opId !== snapshot.opId);
}

function queueSharedDrawing(changes) {
  if (!canEditShared()) return;
  const record = current();
  const operation = { opId: id(), changes };
  record.pending.push(operation);
  render();
  drawingWrites = drawingWrites.then(async () => {
    try {
      const snapshot = await sharedRequest(route.workspace + '/drawing', operation);
      acceptSharedDrawing(snapshot);
      delete record.syncError;
    } catch (error) {
      record.pending = record.pending.filter(item => item !== operation);
      record.syncError = error.message;
      toast(error.message);
    }
    render();
  });
}

function history() {
  if (!histories.has(current().id)) histories.set(current().id, { undo: [], redo: [] });
  return histories.get(current().id);
}

function inverse(before, changes) {
  const entries = new Map(before.items.map(item => [item.id, item]));
  const reversed = [];
  for (const action of changes.items || []) {
    const item = entries.get(action.id);
    if (!item) reversed.push({ id: action.id, remove: true });
    else if (action.remove) reversed.push({ id: action.id, create: true, patch: item });
    else {
      const patch = Object.fromEntries(Object.keys(action.patch).filter(key => key !== 'id').map(key => [key, item[key]]));
      reversed.push({ id: action.id, patch });
    }
  }
  return { items: reversed.reverse() };
}

function apply(changes) {
  if (isolatedMode) return queueSharedDrawing(changes);
  const record = current();
  delete record.placeholder;
  if (isSynced(record) || registrations.has(record.id)) sync.enqueue(record, changes);
  else {
    record.board = applyChanges(record.board, changes);
    save();
    render();
  }
}

function edit(changes) {
  if (isolatedMode && !canEditShared()) return;
  if (changes.items?.length) {
    const stack = history();
    stack.undo.push({ forward: changes, reverse: inverse(board(), changes) });
    if (stack.undo.length > 80) stack.undo.shift();
    stack.redo.length = 0;
  }
  apply(changes);
}

function undo() {
  const stack = history();
  const entry = stack.undo.pop();
  if (!entry) return;
  stack.redo.push(entry);
  apply(entry.reverse);
  toast('Change undone.');
}

function redo() {
  const stack = history();
  const entry = stack.redo.pop();
  if (!entry) return;
  stack.undo.push(entry);
  apply(entry.forward);
  toast('Change redone.');
}

function render() {
  const record = current();
  const activeBoard = board();
  document.title = activeBoard.name + ' · Lambda Institute';
  $('workspace-name').classList.remove('sr-only');
  $('workspace-name').textContent = activeBoard.name;
  $('canvas-view').dataset.workspace = record.id;
  const visible = dashboardItems(activeBoard).map(item => {
    if (!sharedStatus || item.id !== rootAgentId) return item;
    return { ...item, values: { ...item.values, agent_provider: 'codex' } };
  });
  canvas.setBoard(activeBoard, visible, record.id);
  restoreDashboard.hidden = !activeBoard.items.some(item => item.values?.dashboard_cleared);
  setTerminalBoard({ ...activeBoard, items: visible }, record.id, canvas.frame(), canCloseDashboardAgent);
  setAccountsBoard(record.id);
  talk?.setBoard(isolatedMode && !sharedStatus ? null : record.id);
  webDev?.selectBoard(isolatedMode ? { ...record, site: Boolean(sharedStatus?.preview) } : record);
  devices?.sync();
  workers?.activate(record.id);
  const controls = history();
  canvas.setHistory(controls.undo.length, controls.redo.length);
  if (inspectorId && !activeBoard.items.some(item => item.id === inspectorId)) closeInspector();
  renderSave();
}

function renderWorkspaceList(results, message = '') {
  searchStatus.textContent = message;
  searchStatus.hidden = !message;
  const byId = new Map(state.workspaces.map(record => [record.id, record]));
  const rows = results ?? state.workspaces.map(record => ({ id: record.id }));
  const query = boardQuery.value.trim().toLowerCase();
  const privateRows = isolatedMode ? scopedPrivateBoards.filter(record => record.name.toLowerCase().includes(query)).map(record =>
    '<div class="board-list-row"><a href="/board/#workspace=' + esc(record.id) + '" data-workspace="' + esc(record.id) +
    '"><span class="board-list-text">' + esc(record.name) + '</span></a></div>'
  ).join('') : rows.map(({ id: workspaceId, snippet }) => {
    const record = byId.get(workspaceId);
    if (!record) return '';
    const name = esc(renderedBoard(record).name);
    const key = esc(record.id);
    const active = record.id === current().id ? ' aria-current="true"' : '';
    return '<div class="board-list-row"><button type="button" data-workspace="' + key + '"' + active +
      '><span class="board-list-text">' + name + (snippet ? '<span class="board-list-snippet">' + esc(snippet) + '</span>' : '') + '</span>' +
      (record.secret ? '<span class="board-list-shared">Shared</span>' : '') + '</button>' +
      '<button class="chrome-button" type="button" data-board-actions="' + key + '" aria-label="Actions for ' + name + '" aria-controls="board-row-menu" aria-expanded="false">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M5 12h.01m7 0h.01m7 0h.01"></path></svg></button></div>';
  }).join('');
  const isolatedRows = isolatedBoards.filter(record => record.name.toLowerCase().includes(query)).map(record =>
    '<div class="board-list-row"><a href="/devboard/' + esc(record.id) + '" data-isolated-board="' + esc(record.id) +
    '"' + (record.id === route.workspace ? ' aria-current="page"' : '') + '><span class="board-list-text">' + esc(record.name) +
    '<span class="board-list-shared-subtitle">Shared board</span></span></a></div>'
  ).join('');
  const markup = privateRows + isolatedRows;
  if (isolatedMode) {
    searchStatus.textContent = 'No boards match.';
    searchStatus.hidden = !query || Boolean(markup);
  }
  if (markup === workspaceListMarkup) return;
  hideRowMenu();
  const previous = document.activeElement?.dataset.boardActions;
  workspaceListMarkup = markup;
  workspaceList.innerHTML = markup;
  if (previous) focusBoardActions(previous);
}

function refreshSearch() {
  const query = boardQuery.value.trim();
  const version = ++searchVersion;
  clearTimeout(searchTimer);
  if (isolatedMode) return renderWorkspaceList();
  if (!query) return renderWorkspaceList();
  const documents = searchDocuments(state.workspaces, renderedBoard);
  const literal = keywordSearch(documents, query);
  if (searchMode === 'keyword') return renderWorkspaceList(literal, literal.length ? '' : 'No boards match.');
  renderWorkspaceList(literal, contextReady ? 'Looking for related boards…' : 'Loading AI search model…');
  const isCurrent = () => version === searchVersion && boardsDrawer.open;
  searchTimer = setTimeout(async () => {
    if (!isCurrent()) return;
    try {
      const encoder = await prepareContextSearch();
      contextReady = true;
      if (!isCurrent()) return;
      searchStatus.textContent = 'Looking for related boards…';
      const results = await contextSearch(documents, query, isCurrent, encoder);
      if (isCurrent()) renderWorkspaceList(results, results.length ? '' : 'No related boards found.');
    } catch (error) {
      if (isCurrent()) {
        searchMode = 'keyword';
        for (const button of searchModes) button.setAttribute('aria-pressed', String(button.dataset.search === searchMode));
        renderWorkspaceList(literal, 'AI search unavailable. Showing keyword results.');
      }
      if (error.name !== 'TimeoutError') console.error('Board context search:', error);
    }
  }, 180);
}

function activate(record) {
  if (record.id !== state.activeId) closeable = new Set();
  state.activeId = record.id;
  const address = new URL(window.location.href);
  if (record.site && !new URLSearchParams(address.hash.slice(1)).has('join')) {
    address.hash = 'workspace=' + record.id;
    window.history.replaceState(window.history.state, '', address);
  }
  closeInspector();
  save();
  render();
  sync?.activate(record);
}

function connectWorkspace(record) {
  if (record.site) return Promise.resolve();
  if (registrations.has(record.id)) return registrations.get(record.id);
  record.pending ||= [];
  const request = registerWorkspace(record, importClient).then(snapshot => {
    const { board: boardData, revision } = snapshot;
    Object.assign(record, { board: cleanBoard(boardData), revision, site: true });
    delete record.placeholder;
    delete record.syncError;
    if (ready && record.id === current().id) {
      sync.activate(record);
      render();
    }
    sync.flush(record);
    save();
  }).finally(() => registrations.delete(record.id));
  registrations.set(record.id, request);
  return request;
}

function persistTalkBoard(boardId) {
  const record = state.workspaces.find(workspace => workspace.id === boardId);
  if (!record || record.site) return;
  delete record.placeholder;
  save();
  return connectWorkspace(record);
}

async function refreshWorkspaces() {
  if (route.catalogue || boardsDrawer.open) void refreshDirectory();
  if (route.catalogue) return;
  if (isolatedMode) return refreshSharedWorkspace();
  if (indexLoading) return;
  indexLoading = true;
  try {
    const index = await listWorkspaces();
    const byId = new Map(index.map(entry => [entry.id, entry]));
    for (const record of state.workspaces.slice()) {
      const entry = byId.get(record.id);
      if (record.site || record.placeholder || entry?.archived) continue;
      await connectWorkspace(record).catch(error => { record.syncError = error.message; });
    }

    await Promise.all(index.filter(entry => !entry.archived).map(async entry => {
      let record = state.workspaces.find(candidate => candidate.id === entry.id);
      if (record?.site && record === current() && ready || record?.pending?.length
          || record?.site && record.revision >= entry.revision) return;
      if (record && !record.site && !record.placeholder) return;
      let data;
      try { data = await fetchWorkspace(entry.id); } catch { return; }
      record = state.workspaces.find(candidate => candidate.id === entry.id);
      if (record?.pending?.length || record?.site && record.revision >= data.revision) return;
      if (record) Object.assign(record, data, {
        board: cleanBoard(data.board), site: true, placeholder: false, pending: record.pending || []
      });
      else state.workspaces.push({ ...data, board: cleanBoard(data.board), site: true, pending: [] });
    }));

    if (state.workspaces.some(record => record.site && !byId.get(record.id)?.archived)) {
      state.workspaces = state.workspaces.filter(record => !record.placeholder);
    }
    state.workspaces = state.workspaces.filter(record => !byId.get(record.id)?.archived || record.pending?.length);
    if (!state.workspaces.length) state.workspaces.push({ ...starter(), placeholder: true });
    if (!state.workspaces.some(record => record.id === state.activeId)) {
      if (ready) activate(state.workspaces[0]);
      else state.activeId = state.workspaces[0].id;
    }
    save();
    if (ready && boardsDrawer.open) refreshSearch();
  } catch { /* Cached workspaces remain usable until the site reconnects. */ }
  finally { indexLoading = false; }
}

function updateSharedWorkspace(status) {
  sharedStatus = status;
  acceptSharedDrawing(status.drawing);
  const terminalEnabled = canEditShared();
  $('workspace-access').hidden = true;
  $('shared-workspace-label').hidden = false;
  $('tool-dock').hidden = !terminalEnabled;
  $('terminal-tab').hidden = !terminalEnabled;
  $('talk-tab').hidden = status.role === 'public';
  $('web-dev-tab').hidden = !status.preview;
  $('integrations-tab').hidden = status.role === 'public';
  submissionsDatabase?.setAvailable(status.submissionsDb === true && status.role !== 'public');
  boardController?.show(terminalEnabled);
  integrations.render(status);
  if (document.querySelector('.view-tabs [aria-selected="true"]')?.hidden) openBoardView('dashboard-tab');
  if (!$('terminal-view').hidden && !hasTerminalSelection()) integrations.activateDefaultTerminal();
  render();
}

function showSharedAccess(error) {
  const pending = Boolean(location.hash);
  const signIn = $('workspace-sign-in');
  signIn.href = googleBoardSignIn();
  signIn.rel = 'noopener';
  signIn.hidden = ![401, 403].includes(error?.status);
  $('workspace-retry').hidden = !pending;
  $('workspace-access-message').textContent = error?.message || (isolatedBoards.length ? 'Open a board from the Boards menu.' : 'No boards have been shared with you yet.');
  $('workspace-access').hidden = false;
  $('shared-workspace-label').hidden = !route.workspace;
  $('tool-dock').hidden = true;
  $('terminal-tab').hidden = true;
  $('integrations-tab').hidden = true;
  submissionsDatabase?.setAvailable(false);
  $('web-dev-tab').hidden = true;
  $('talk-tab').hidden = true;
  talk?.setBoard(null);
  boardController?.show(false);
}

async function refreshDirectory() {
  if (directoryLoading) return;
  directoryLoading = true;
  try {
    const { boards, mainBoards } = await sharedRequest(isolatedMode ? 'menu' : 'mine', undefined, AbortSignal.timeout(5000));
    isolatedBoards = boards.filter(entry => /^[a-f0-9]{32}$/.test(entry.id) && typeof entry.name === 'string');
    scopedPrivateBoards = mainBoards || [];
    if (route.catalogue) showSharedAccess();
  } catch (error) {
    if (isolatedMode) {
      isolatedBoards = [];
      scopedPrivateBoards = [];
    }
    if (route.catalogue) showSharedAccess(error);
  } finally {
    directoryLoading = false;
    if (boardsDrawer.open) refreshSearch();
  }
}

async function refreshSharedWorkspace() {
  if (indexLoading) return;
  indexLoading = true;
  try {
    updateSharedWorkspace(await openSharedWorkspace(route.workspace));
  } catch (error) {
    sharedStatus = undefined;
    openBoardView('dashboard-tab');
    showSharedAccess(error);
  } finally {
    indexLoading = false;
  }
}

function openInspector(itemId) {
  const model = board();
  const item = model.items.find(candidate => candidate.id === itemId);
  if (!item) return;
  inspectorId = itemId;
  canvas.select([itemId], false);
  $('item-kind').textContent = labelFor(model, item);
  itemForm.elements.title.required = isRecord(item);
  for (const key of ['title', 'notes', 'label', 'due', 'status']) itemForm.elements.namedItem(key).value = key === 'title' ? item.values?.diagram_title || item.title : item[key];
  const type = model.types.find(candidate => candidate.id === item.type);
  const custom = $('custom-fields');
  custom.replaceChildren();
  for (const field of type?.fields || []) {
    const label = document.createElement('label');
    const input = document.createElement(field.kind === 'json' ? 'textarea' : 'input');
    input.name = 'custom-' + field.id;
    if (field.kind === 'json') {
      input.dataset.format = 'json';
      input.rows = 4;
      input.maxLength = 12000;
      input.addEventListener('input', () => input.setCustomValidity(''));
    } else input.type = field.kind;
    if (field.kind === 'number') input.step = 'any';
    if (field.kind === 'checkbox') {
      label.className = 'checkbox-field';
      input.checked = Boolean(item.values[field.id]);
      label.append(input, document.createTextNode(field.name));
    } else {
      input.value = item.values[field.id] ?? '';
      label.append(document.createTextNode(field.name), input);
    }
    custom.append(label);
  }
  $('inspector').hidden = false;
  itemForm.elements.title.focus({ preventScroll: true });
}

function closeInspector() {
  const wasInside = $('inspector').contains(document.activeElement);
  inspectorId = undefined;
  $('inspector').hidden = true;
  if (wasInside) $('canvas-stage').focus({ preventScroll: true });
}

itemForm.addEventListener('submit', event => {
  event.preventDefault();
  const item = board().items.find(candidate => candidate.id === inspectorId);
  if (!item) return;
  const data = new FormData(itemForm);
  const patch = {};
  for (const key of ['title', 'notes', 'label', 'due', 'status']) {
    const value = data.get(key).trim();
    const current = key === 'title' ? item.values?.diagram_title || item.title : item[key];
    if (current !== value) patch[key] = value;
  }
  const values = { ...item.values };
  // Keep a manually edited agent label through worker refreshes, without changing execution identity.
  if (isAgent(item) && patch.title !== undefined) { values.diagram_title = patch.title; delete patch.title; }
  for (const field of $('custom-fields').querySelectorAll('input, textarea')) {
    const fieldId = field.name.slice(7);
    if (field.dataset.format === 'json' && field.value.trim()) {
      try { JSON.parse(field.value); }
      catch {
        field.setCustomValidity('Enter valid JSON.');
        field.reportValidity();
        return;
      }
    }
    values[fieldId] = field.type === 'checkbox' ? field.checked : field.type === 'number' && field.value !== '' ? field.valueAsNumber : field.value;
  }
  if (JSON.stringify(values) !== JSON.stringify(item.values)) patch.values = values;
  if (Object.keys(patch).length) {
    edit({ items: [{ id: item.id, patch }] });
    toast('Item saved.');
  }
});

function showNewItem(options = {}) {
  placement = options;
  newForm.reset();
  newForm.elements.type.innerHTML = [
    ...[['diagram', 'Architecture node'], ['card', 'Card'], ['note', 'Note'], ['box', 'Box'], ['ellipse', 'Ellipse'], ['text', 'Text']].map(([key, label]) => `<option value="${key}">${label}</option>`),
    ...board().types.map(type => `<option value="custom:${esc(type.id)}">${esc(type.name)}</option>`)
  ].join('');
  newForm.elements.type.value = options.kind || 'card';
  $('new-item-dialog').showModal();
  newForm.elements.title.focus();
}

newForm.addEventListener('submit', event => {
  event.preventDefault();
  const title = newForm.elements.title.value.trim();
  if (!title) return newForm.elements.title.focus();
  const [selectedKind, type] = newForm.elements.type.value.split(':');
  const kind = selectedKind === 'diagram' ? 'card' : selectedKind;
  const point = canvas.center();
  const itemId = id();
  const item = {
    kind, type, title, color: placement.color || defaultInk,
    x: placement.x ?? point.x - 95, y: placement.y ?? point.y - 45,
    w: selectedKind === 'diagram' ? 252 : kind === 'text' ? 260 : 216, h: selectedKind === 'diagram' ? 72 : kind === 'text' ? 42 : 108,
    values: selectedKind === 'diagram' ? { diagram_node: true } : {}
  };
  item.parent = canvas.containerFor(item);
  $('new-item-dialog').close();
  const actions = [{ id: itemId, create: true, patch: item }];
  if (placement.connectFrom) actions.push({ id: id(), create: true, patch: { kind: 'arrow', from: placement.connectFrom, to: itemId } });
  edit({ items: actions });
  openInspector(itemId);
});

function renameWorkspace(record) {
  editingWorkspaceId = record.id;
  const selected = renderedBoard(record);
  workspaceForm.elements.name.value = selected.name;
  workspaceForm.elements.description.value = selected.description;
  $('workspace-dialog').showModal();
}

function newWorkspace() {
  const names = new Set(state.workspaces.map(record => renderedBoard(record).name));
  let name = 'Untitled board';
  for (let number = 2; names.has(name); number += 1) name = `Untitled board ${number}`;
  const record = starter(name);
  state.workspaces.unshift(record);
  activate(record);
  connectWorkspace(record).catch(error => { record.syncError = error.message; renderSave(); });
  boardsDrawer.close();
  const focusTarget = $('canvas-view').hidden ? boardsToggle : $('canvas-stage');
  focusTarget.focus({ preventScroll: true });
}

workspaceForm.addEventListener('submit', event => {
  event.preventDefault();
  const name = workspaceForm.elements.name.value.trim();
  if (!name) return workspaceForm.elements.name.focus();
  const description = workspaceForm.elements.description.value.trim();
  const record = state.workspaces.find(candidate => candidate.id === editingWorkspaceId);
  $('workspace-dialog').close();
  if (!record) return;
  const changes = { meta: { name, description } };
  if (record.id === current().id) apply(changes);
  else if (isSynced(record) || registrations.has(record.id)) sync.enqueue(record, changes);
  else {
    record.board = applyChanges(record.board, changes);
    save();
  }
  if (boardsDrawer.open && !record.secret) refreshSearch();
});

function drawFields() {
  $('type-fields').innerHTML = fields.map(field => `<div class="type-field" data-field="${esc(field.id)}"><label><span class="sr-only">Field name</span><input required maxlength="45" placeholder="Field name" data-field-name value="${esc(field.name)}"></label><label><span class="sr-only">Field type</span><select data-field-kind>${fieldKinds.map(kind => `<option value="${kind}"${field.kind === kind ? ' selected' : ''}>${typeLabels[kind]}</option>`).join('')}</select></label><button type="button" class="icon-button" data-remove-field aria-label="Remove field">×</button></div>`).join('');
}

function readFields() {
  fields = [...$('type-fields').querySelectorAll('[data-field]')].map(row => ({
    id: row.dataset.field, name: row.querySelector('[data-field-name]').value.trim(),
    kind: row.querySelector('[data-field-kind]').value
  }));
}

function selectType() {
  const existing = board().types.find(type => type.id === typesForm.elements.type.value);
  typesForm.elements.name.value = existing?.name || '';
  fields = existing?.fields.map(field => ({ ...field })) || [];
  drawFields();
}

$('manage-types').addEventListener('click', () => {
  typesForm.elements.type.innerHTML = '<option value="">New custom type</option>' +
    board().types.map(type => `<option value="${esc(type.id)}">${esc(type.name)}</option>`).join('');
  selectType();
  $('types-dialog').showModal();
});
typesForm.elements.type.addEventListener('change', selectType);
$('add-field').addEventListener('click', () => {
  readFields();
  if (fields.length >= 20) return;
  fields.push({ id: id(), name: '', kind: 'text' });
  drawFields();
  $('type-fields').lastElementChild.querySelector('input').focus();
});
$('type-fields').addEventListener('click', event => {
  if (!event.target.hasAttribute('data-remove-field')) return;
  readFields();
  fields = fields.filter(field => field.id !== event.target.closest('[data-field]').dataset.field);
  drawFields();
  $('add-field').focus();
});
typesForm.addEventListener('submit', event => {
  event.preventDefault();
  readFields();
  const name = typesForm.elements.name.value.trim();
  if (!name) return typesForm.elements.name.focus();
  if (fields.some(field => !field.name)) return;
  if (!typesForm.elements.type.value && board().types.length >= 50) return toast('This workspace already has 50 custom types.');
  apply({ types: [{ id: typesForm.elements.type.value || id(), name, fields }] });
  $('types-dialog').close();
  toast('Custom type saved.');
});

function renderShare() {
  const record = current();
  $('share-name-label').hidden = !record.site;
  $('invite-label').hidden = !record.site;
  $('invite-url').value = record.site ? `${location.origin}/board/#workspace=${record.id}` : '';
  shareForm.elements.displayName.value = sync.getName();
}

$('share-board').addEventListener('click', () => {
  $('share-feedback').textContent = '';
  renderShare();
  $('share-dialog').showModal();
});
shareForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('share-action');
  const record = current();
  button.disabled = true;
  try {
    await connectWorkspace(record);
    if (current().id !== record.id) return;
    sync.setName(shareForm.elements.displayName.value);
    renderShare();
    if (navigator.clipboard) {
      await navigator.clipboard.writeText($('invite-url').value);
      $('share-feedback').textContent = 'Board link copied.';
    } else {
      $('invite-url').select();
      $('share-feedback').textContent = 'Copy the selected board link.';
    }
  } catch (error) {
    $('share-feedback').textContent = error.message;
  } finally { button.disabled = false; }
});

function focusBoardActions(workspaceId) {
  const button = workspaceList.querySelector('[data-board-actions="' + CSS.escape(workspaceId) + '"]');
  (button || boardQuery).focus({ preventScroll: true });
}

function hideRowMenu() {
  rowMenuOpener?.setAttribute('aria-expanded', 'false');
  if (rowMenu.matches(':popover-open')) rowMenu.hidePopover();
}

function showRowMenu(opener) {
  const wasOpen = rowMenu.matches(':popover-open') && rowMenuOpener === opener;
  hideRowMenu();
  if (wasOpen) return;
  rowMenuOpener = opener;
  const record = state.workspaces.find(candidate => candidate.id === opener.dataset.boardActions);
  $('share-isolated-board').textContent = isolatedBoards.some(entry => entry.source === record.id)
    ? 'Open shared board' : 'Create shared Board…';
  $('delete-listed-board').textContent = record.site ? 'Archive board' : 'Remove from list';
  rowMenu.showPopover();
  const rect = opener.getBoundingClientRect();
  const top = rect.bottom + rowMenu.offsetHeight + 8 <= window.innerHeight ? rect.bottom + 3 : rect.top - rowMenu.offsetHeight - 3;
  rowMenu.style.left = Math.max(8, rect.right - rowMenu.offsetWidth) + 'px';
  rowMenu.style.top = Math.max(8, top) + 'px';
  opener.setAttribute('aria-expanded', 'true');
  $('rename-listed-board').focus({ preventScroll: true });
}

rowMenu.addEventListener('toggle', () => {
  if (!rowMenu.matches(':popover-open')) rowMenuOpener?.setAttribute('aria-expanded', 'false');
});
workspaceList.addEventListener('scroll', hideRowMenu);
window.addEventListener('resize', hideRowMenu);

workspaceList.addEventListener('click', event => {
  const actions = event.target.closest('[data-board-actions]');
  if (actions) return showRowMenu(actions);
  const target = event.target.closest('[data-workspace]');
  const next = target && state.workspaces.find(candidate => candidate.id === target.dataset.workspace);
  if (!next) return;
  if (next.id !== current().id) activate(next);
  boardsDrawer.close();
  const focusTarget = $('canvas-view').hidden ? boardsToggle : $('canvas-stage');
  focusTarget.focus({ preventScroll: true });
});
workspaceList.addEventListener('contextmenu', event => {
  const opener = event.target.closest('.board-list-row')?.querySelector('[data-board-actions]');
  if (!opener) return;
  event.preventDefault();
  showRowMenu(opener);
});
$('share-isolated-board').addEventListener('click', async () => {
  const record = state.workspaces.find(candidate => candidate.id === rowMenuOpener?.dataset.boardActions);
  hideRowMenu();
  if (!record) return;
  const name = renderedBoard(record).name;
  const existing = isolatedBoards.find(entry => entry.source === record.id);
  if (existing) return location.assign('/boards/' + existing.id);
  if (!window.confirm('Create a separate shared Board for “' + name + '”? It starts with a fresh driver.')) return;
  try {
    const response = await fetch('/board/shared/api/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: record.id, name }),
    });
    const data = await response.json();
    if (!response.ok || !/^[a-f0-9]{32}$/.test(data.id)) throw Error(data.error || 'Could not create the shared Board.');
    location.assign('/boards/' + data.id);
  } catch (error) { toast(error.message); }
});
boardQuery.addEventListener('input', refreshSearch);
for (const button of searchModes) {
  button.addEventListener('click', () => {
    searchMode = button.dataset.search;
    for (const option of searchModes) option.setAttribute('aria-pressed', String(option === button));
    refreshSearch();
    boardQuery.focus();
  });
}

$('rename-listed-board').addEventListener('click', () => {
  const record = state.workspaces.find(candidate => candidate.id === rowMenuOpener?.dataset.boardActions);
  hideRowMenu();
  if (record) renameWorkspace(record);
});
$('workspace-dialog').addEventListener('close', () => {
  if (boardsDrawer.open) focusBoardActions(editingWorkspaceId);
});

const deleteDialog = $('delete-board-dialog');
$('delete-listed-board').addEventListener('click', () => {
  const record = state.workspaces.find(candidate => candidate.id === rowMenuOpener?.dataset.boardActions);
  hideRowMenu();
  if (!record) return;
  deletingWorkspaceId = record.id;
  const name = renderedBoard(record).name;
  const action = record.site ? 'Archive board' : 'Remove from list';
  $('delete-board-title').textContent = action;
  $('confirm-delete-board').textContent = action;
  $('delete-board-description').textContent = record.site
    ? `Archive "${name}" for everyone? Board history will be retained.`
    : `Remove "${name}" from this browser?`;
  deleteDialog.showModal();
});
$('delete-board-form').addEventListener('submit', async event => {
  event.preventDefault();
  const record = state.workspaces.find(candidate => candidate.id === deletingWorkspaceId);
  if (isSynced(record) && record.pending?.length) {
    $('delete-board-description').textContent = 'Wait for changes to sync before removing this shared board.';
    return;
  }
  if (!record) { deleteDialog.close(); return; }
  if (record.site) {
    const button = $('confirm-delete-board');
    button.disabled = true;
    try { await archiveWorkspace(record.id); }
    catch (error) { $('delete-board-description').textContent = error.message; return; }
    finally { button.disabled = false; }
  }
  deleteDialog.close();
  state.workspaces = state.workspaces.filter(candidate => candidate.id !== record.id);
  histories.delete(record.id);
  if (!state.workspaces.length) state.workspaces.push({ ...starter(), placeholder: true });
  if (state.activeId === record.id) activate(state.workspaces[0]);
  else save();
  refreshSearch();
});
deleteDialog.addEventListener('close', () => focusBoardActions(deletingWorkspaceId));
document.querySelectorAll('[data-dismiss]').forEach(button => button.addEventListener('click', () => $(button.dataset.dismiss).close()));
$('add-workspace').addEventListener('click', newWorkspace);
$('edit-workspace').hidden = !route.workspace;
$('edit-workspace').addEventListener('click', () => renameWorkspace(current()));
$('cancel-workspace').addEventListener('click', () => $('workspace-dialog').close());
$('add-item').addEventListener('click', () => showNewItem());
$('close-inspector').addEventListener('click', closeInspector);

const boardMenu = $('board-menu');
const boardMenuButton = $('board-menu-button');
const restoreDashboard = document.createElement('button');
restoreDashboard.type = 'button';
restoreDashboard.textContent = 'Restore Dashboard items';
restoreDashboard.hidden = true;
$('edit-workspace').after(restoreDashboard);
restoreDashboard.addEventListener('click', () => {
  const items = board().items.filter(item => item.values?.dashboard_cleared).map(item => {
    const values = { ...item.values };
    delete values.dashboard_cleared;
    return { id: item.id, patch: { values } };
  });
  if (items.length) edit({ items });
});
initThemeCustomizer($('switch-theme'), document.querySelector('meta[name="theme-color"]'));
function positionBoardMenu() {
  if (boardMenu.hidden) return;
  const button = boardMenuButton.getBoundingClientRect();
  const edge = $('tool-dock').dataset.edge;
  const { offsetWidth: width, offsetHeight: height } = boardMenu;
  const beside = edge === 'left' || edge === 'right';
  let x = button.right - width;
  if (edge === 'left') x = button.right + 8;
  if (edge === 'right') x = button.left - width - 8;
  const y = beside ? button.top : edge === 'bottom' ? button.top - height - 8 : button.bottom + 8;
  boardMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  boardMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
}
function toggleBoardMenu(open) {
  boardMenu.hidden = !open;
  boardMenuButton.setAttribute('aria-expanded', String(open));
  canvas.updateDock();
  if (open) positionBoardMenu();
}
function openBoardsDrawer() {
  if (!boardMenu.hidden) toggleBoardMenu(false);
  boardsDrawer.showModal();
  boardsToggle.setAttribute('aria-expanded', 'true');
  refreshSearch();
}
boardsToggle.addEventListener('click', () => {
  openBoardsDrawer();
  void refreshDirectory();
});
boardsDrawer.addEventListener('close', () => {
  boardsToggle.setAttribute('aria-expanded', 'false');
  hideRowMenu();
  searchVersion += 1;
  clearTimeout(searchTimer);
});
boardsDrawer.addEventListener('click', event => {
  if (event.target !== boardsDrawer) return;
  const { left, right, top, bottom } = boardsDrawer.getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
    boardsDrawer.close();
  }
});
boardMenuButton.addEventListener('click', event => {
  toggleBoardMenu(boardMenu.hidden);
  if (event.detail === 0 && !boardMenu.hidden) boardMenu.querySelector('button:not([hidden])')?.focus();
});
boardMenu.addEventListener('click', event => {
  if (event.target.closest('button')) toggleBoardMenu(false);
});
document.addEventListener('pointerdown', event => {
  if (!boardMenu.hidden && !boardMenuButton.contains(event.target) && !boardMenu.contains(event.target)) toggleBoardMenu(false);
});
window.addEventListener('resize', positionBoardMenu);
$('full-screen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { toast('Full-screen mode is unavailable in this browser.'); }
});
document.addEventListener('fullscreenchange', () => {
  $('full-screen').textContent = document.fullscreenElement ? 'Exit full screen' : 'Enter full screen';
});
$('dock-position').addEventListener('change', () => {
  toggleBoardMenu(false);
  $('active-tool').focus();
});

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || $('canvas-view').hidden || document.querySelector('dialog[open]') || event.target.closest('.view-tabs')) return;
  if (event.key === 'Escape' && !boardMenu.hidden) { toggleBoardMenu(false); $('active-tool').focus(); return; }
  if (event.key === 'Escape' && inspectorId) { closeInspector(); return; }
  if (event.target.matches('input, textarea, select, [contenteditable]')) return;
  if (['Delete', 'Backspace'].includes(event.key) && canvas.deleteSelected()) {
    event.preventDefault();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
  }
});

async function openInvite() {
  const link = new URLSearchParams(location.hash.slice(1));
  const workspace = link.get('workspace');
  if (workspace && /^[a-zA-Z0-9_-]{1,80}$/.test(workspace)) {
    const record = state.workspaces.find(candidate => candidate.id === workspace);
    if (record) activate(record);
    else toast('This board is unavailable.');
    return;
  }
  const invite = link.get('join');
  if (!invite) return;
  try {
    const data = await joinBoard(invite);
    const existing = state.workspaces.find(record => record.id === data.id);
    if (existing) {
      Object.assign(existing, data);
      activate(existing);
    } else {
      const shared = { ...data, pending: [] };
      state.workspaces.unshift(shared);
      activate(shared);
    }
    await connectWorkspace(current());
    window.history.replaceState(null, '', location.pathname + location.search);
    requestAnimationFrame(() => canvas.fit());
    toast('Shared workspace opened.');
  } catch (error) {
    toast(error.message);
  }
}

const viewUrl = new URL(location.href);
if (!isolatedMode && viewUrl.searchParams.get('preview') === 'agent-tree') {
  let example = state.workspaces.find(record => record.id === 'agent-tree-preview');
  if (!example) {
    example = previewAgentTree();
    state.workspaces.unshift(example);
  }
  state.activeId = example.id;
  viewUrl.searchParams.delete('preview');
  window.history.replaceState(null, '', viewUrl.pathname + viewUrl.search + viewUrl.hash);
}
if (isolatedMode) {
  document.body.classList.add('isolated-workspace');
  for (const key of ['open-devices', 'open-multiagent-settings', 'add-workspace', 'share-board',
    'talk-tab', 'web-dev-tab', 'terminal-tab', 'tool-dock']) $(key).hidden = true;
  document.querySelector('.search-modes').hidden = true;
  $('board-ssh-access').hidden = true;
  $('workspace-retry').addEventListener('click', refreshWorkspaces);
  if (route.workspace) useDriverTerminal(driverTransport(route.workspace, () => sharedStatus?.account));
}
if (route.catalogue) showSharedAccess(route.error);
else await refreshWorkspaces();
ready = true;
if (!isolatedMode && location.hash) await openInvite();
activate(current());
if (sharedStatus && canEditShared()) {
  if (sharedStatus.role === 'owner' && !sharedStatus.paired) openBoardView('integrations-tab');
}
if (route.catalogue && !route.error && isolatedBoards.length) openBoardsDrawer();
setInterval(refreshWorkspaces, 8000);
window.addEventListener('online', refreshWorkspaces);
window.addEventListener('focus', refreshWorkspaces);
window.addEventListener('board:viewchange', event => {
  if (!ready) return;
  if (event.detail.view !== 'integrations-view') submissionsDatabase?.close();
  if (event.detail.view === 'canvas-view') render();
  if (event.detail.view === 'terminal-view') {
    setTerminalFrame(canvas.frame());
    if (sharedStatus && !event.detail.agentId && !hasTerminalSelection()) integrations.activateDefaultTerminal();
  }
});
window.addEventListener('resize', () => {
  if (ready && !$('terminal-view').hidden) setTerminalFrame(canvas.frame());
});
