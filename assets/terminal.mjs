import { agentMinimap } from './agent-minimap.mjs';
import { isAgent, rootAgentId } from './model.mjs';
import { workspaceModeTabs } from './workspace-ui.mjs';
import { terminalConnection } from './terminal-connection.mjs';
import { agentTerminals } from './agent-terminals.mjs';

const tabs = workspaceModeTabs();
const picker = document.getElementById('terminal-layout-picker');
const trigger = document.getElementById('terminal-layout');
const options = document.getElementById('terminal-layout-options');
const terminal = document.getElementById('terminal-view');
const devices = document.getElementById('devices-view');
const devicesButton = document.getElementById('open-devices');
const grid = document.getElementById('terminal-panes');
const agentView = document.getElementById('agent-terminals');
const agentButton = document.getElementById('open-agent-terminals');
const contextDialog = document.getElementById('terminal-context-dialog');
const contextDraft = document.getElementById('terminal-context-draft');
const contextStatus = document.getElementById('terminal-context-status');
const team = agentTerminals(agentView, id => id === rootAgentId && openRootContext ? openRootContext() : team.select(id));
const layouts = {
  single: [1, 1, 'Full screen'], columns: [2, 1, 'Left / right'], rows: [1, 2, 'Top / bottom'],
  three: [3, 1, 'Three columns'], four: [2, 2, 'Four panes'], six: [3, 2, 'Six panes']
};
const storageKey = 'lambda.board.terminal';
const driverModes = new Set(['shell', 'codex', 'claude', 'claude-code']);
let saved;
try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
const splits = saved?.splits && typeof saved.splits === 'object' ? saved.splits : {};
let layout = Object.hasOwn(layouts, saved?.layout) ? saved.layout : 'single';
let sizes;
let drag;
let boardItems = [];
let boardModel = { items: boardItems, types: [] };
let dashboardFrame;
let canCloseInDashboard;
let boardId;
let panes = [];
let driver;
let terminalMode;
let openRootContext;
const assignments = new Map();

function showTerminalMode(mode) {
  terminalMode = mode;
  const agents = !driver && (mode === 'agents' || (!mode && team.hasTeam()));
  grid.hidden = agents;
  agentView.hidden = !agents;
  agentButton.setAttribute('aria-pressed', String(agents));
}

export function setRootContextAction(action) {
  openRootContext = action;
}

agentButton.addEventListener('click', () => {
  showTerminalMode('agents');
  team.overview();
});
function terminalAssignments() {
  if (!boardId || !driver?.assignmentKey) return assignments.get(boardId);
  const key = driver.assignmentKey();
  if (!assignments.has(key)) {
    try {
      const items = JSON.parse(sessionStorage.getItem(key));
      if (Array.isArray(items)) assignments.set(key, items.slice(0,6));
    } catch { /* A missing or invalid tab preference starts empty. */ }
    if (!assignments.has(key)) assignments.set(key, []);
  }
  return assignments.get(key);
}
function rememberAssignment(index, value) {
  if (!driver?.assignmentKey && !assignments.has(boardId)) assignments.set(boardId, []);
  const assigned = terminalAssignments();
  if (!assigned) return;
  assigned[index] = value;
  if (driver?.assignmentKey) {
    try { sessionStorage.setItem(driver.assignmentKey(), JSON.stringify(assigned)); } catch {}
  }
}

export function setTerminalFrame(frame, reset = false) {
  dashboardFrame = frame;
  if (!driver) team.dashboard(frame, reset);
  for (const pane of panes) pane.map.dashboard(frame, reset);
}

export function setTerminalBoard(board, key, frame, canClose) {
  dashboardFrame = frame;
  canCloseInDashboard = canClose;
  if (boardId === key && boardItems === board.items) {
    setTerminalFrame(frame);
    return;
  }
  const changed = boardId !== key;
  const agents = new Set(board.items.filter(isAgent).map(item => item.id));
  boardItems = board.items;
  boardModel = board;
  boardId = key;
  if (!driver) {
    if (changed && contextDialog.open) contextDialog.close();
    team.setBoard(key, board, frame);
    showTerminalMode(changed ? undefined : terminalMode);
  }
  const assigned = terminalAssignments();
  for (const [index, pane] of panes.entries()) {
    const removed = assigned?.[index]?.id && !agents.has(assigned[index].id);
    if (removed) rememberAssignment(index, null);
    pane.map.board(board, key, frame, canClose);
    if (changed || removed) pane.restore();
  }
}

function terminalPane(row, column, index) {
  const pane = document.createElement('section');
  pane.className = 'terminal-pane';
  pane.setAttribute('aria-label', 'Terminal ' + (index + 1));
  function place(row, column) {
    pane.style.gridArea = (2 * row + 1) + ' / ' + (2 * column + 1);
    pane.toggleAttribute('data-top-row', !row);
  }
  place(row, column);
  const status = document.createElement('p');
  status.className = 'terminal-session-status';
  status.setAttribute('role', 'status');
  pane.append(status);
  const connection = terminalConnection(pane, status, driver ? { transport: driver.forPane(index), idle: 'Driver terminal' } : {});
  const map = agentMinimap(pane, choose);

  function choose(key, remember = true, savedSettings = false, context) {
    const agent = boardItems.find(item => item.id === key && isAgent(item));
    if (remember && agent) rememberAssignment(index, { id: agent.id, savedSettings, withContext: Boolean(context) });
    map.selection(agent?.id);
    if (agent) return connection.open(boardId, agent, remember, savedSettings, context);
    return driver ? connection.closeRemote() : connection.clear();
  }
  function openDriver(mode, name, reference, paste) {
    if (driverModes.has(mode) && !paste) {
      map.selection(undefined);
      rememberAssignment(index, { mode, name });
    }
    const target = mode === 'claude-code' || (mode === 'shell' && !driver) ? { board: boardId } : reference;
    return connection.openDriver(mode, name, target, paste);
  }
  return {
    pane, map, choose, place, openDriver,
    restore() {
      const assigned = terminalAssignments()?.[index];
      if (driverModes.has(assigned?.mode)) openDriver(assigned.mode, assigned.name);
      else if (!assigned && !driver && index === 0 && !terminal.hidden && agentView.hidden) openDriver('shell', 'Local shell');
      else choose(assigned?.id, false, assigned?.savedSettings, assigned?.withContext);
    },
    dispose: () => driver ? connection.closeRemote() : connection.clear()
  };
}

export function useDriverTerminal(transport) {
  driver = transport;
  showTerminalMode();
  renderLayout(true);
}

export function showDriverTerminal(mode, name, { paste } = {}) {
  showTerminalMode('panes');
  const tab = tabs.find(item => item.id === 'terminal-tab');
  if (tab) openView(tab, undefined, false);
  return panes[0]?.openDriver(mode, name, undefined, paste);
}

document.getElementById('local-shell')?.addEventListener('click', () => showDriverTerminal('shell', 'Local shell'));

export function hasTerminalSelection() {
  return Boolean(terminalAssignments()?.[0]);
}

export function showAgentTerminal(agentId, savedSettings = false, context) {
  const useAgents = !driver;
  showTerminalMode(useAgents ? 'agents' : 'panes');
  const tab = tabs.find(tab => tab.getAttribute('aria-controls') === 'terminal-view');
  if (tab && tab.getAttribute('aria-selected') !== 'true') openView(tab, agentId);
  if (useAgents) return team.select(agentId, savedSettings, context);
  return panes[0]?.choose(agentId, true, savedSettings, context);
}

function formatBoardContext(conversation) {
  const agents = new Map(boardItems.filter(isAgent).map(agent => [agent.id, agent]));
  const roster = [...agents.values()].map(agent => {
    const values = agent.values || {};
    const parent = agents.get(values.agent_parent);
    const details = [values.agent_model || values.agent_requested_model, values.agent_status,
      parent && 'reports to ' + parent.title].filter(Boolean);
    return '- ' + agent.title + (details.length ? ' (' + details.join(', ') + ')' : '');
  });
  const messages = conversation.messages.map(({ author, text, files }) => {
    const message = (text || '').replace(/\r\n?/g, '\n').trim();
    const excerpt = message.length > 1400 ? message.slice(0, 1400) + '… [excerpt]' : message;
    const lines = [excerpt, files.length && 'Attachments: ' + files.join(', ')].filter(Boolean).join('\n');
    return author + ':\n' + lines.split('\n').map(line => '> ' + line).join('\n');
  });
  const agentsText = roster.join('\n');
  const talkText = messages.join('\n\n') || 'No messages yet.';
  // Keep the newest messages within the CLI's command-line size budget.
  return [`Board: ${boardModel.name}`, 'Dashboard agents\n' +
    (agentsText.length <= 3000 ? agentsText : agentsText.slice(0, 3000) + '\n[More agents on the Dashboard]'),
    `Recent Talk with ${conversation.name}\n\n` +
    (talkText.length <= 9500 ? talkText : '[Earlier text omitted]\n' + talkText.slice(-9500))]
    .join('\n\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ');
}

export function showRootTerminalWithContext(conversation) {
  if (conversation.boardId !== boardId || !boardItems.some(item => item.id === rootAgentId)) return;
  return showAgentTerminal(rootAgentId, false, formatBoardContext(conversation));
}

export function showTerminalContextToCopy(conversation) {
  if (conversation.boardId !== boardId) return;
  contextDraft.value = formatBoardContext(conversation);
  contextStatus.textContent = '';
  if (!contextDialog.open) contextDialog.showModal();
}

document.getElementById('copy-board-context').addEventListener('click', async () => {
  const draft = contextDraft.value;
  try {
    await navigator.clipboard.writeText(draft);
    if (draft === contextDraft.value) contextStatus.textContent = 'Context copied.';
  } catch {
    if (draft !== contextDraft.value) return;
    contextDraft.focus();
    contextDraft.select();
    contextStatus.textContent = 'Use your copy shortcut to copy the selected context.';
  }
});
contextDialog.addEventListener('close', () => {
  if (!contextDialog.open) contextDraft.value = '';
});

function layoutIcon(columns, rows) {
  let dividers = rows === 2 ? 'M3 12h18' : '';
  for (let index = 1; index < columns; index += 1) dividers += 'M' + (3 + 18 * index / columns) + ' 5v14';
  return '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">' +
    '<rect x="3" y="5" width="18" height="14" rx="2.5"></rect><path d="' + dividers + '"></path></svg>';
}

const choices = Object.entries(layouts).map(([value, [columns, rows, name]]) => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chrome-button';
  button.dataset.layout = value;
  button.title = name;
  button.setAttribute('aria-label', name);
  button.innerHTML = layoutIcon(columns, rows);
  options.append(button);
  return button;
});

function showOptions(open) {
  options.hidden = !open;
  trigger.setAttribute('aria-expanded', String(open));
}

picker.addEventListener('focusout', event => {
  if (!picker.contains(event.relatedTarget)) showOptions(false);
});
document.addEventListener('pointerdown', event => {
  if (!picker.contains(event.target)) showOptions(false);
});
trigger.addEventListener('click', () => showOptions(options.hidden));
picker.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !options.hidden) {
    event.preventDefault();
    trigger.focus({ preventScroll: true });
    showOptions(false);
  }
  if (event.target === trigger && ['ArrowDown', 'ArrowLeft'].includes(event.key)) {
    event.preventDefault();
    showOptions(true);
    choices.find(button => button.dataset.layout === layout).focus({ preventScroll: true });
  }
});
options.addEventListener('click', event => {
  const choice = event.target.closest('[data-layout]');
  if (!choice) return;
  showTerminalMode('panes');
  if (!driver && !hasTerminalSelection()) panes[0]?.openDriver('shell', 'Local shell');
  if (layout !== choice.dataset.layout) {
    layout = choice.dataset.layout;
    drag = undefined;
    renderLayout();
    saveLayout();
  }
  trigger.focus({ preventScroll: true });
  showOptions(false);
});

export function openBoardView(id) {
  const tab = tabs.find(item => item.id === id);
  if (tab) openView(tab);
}

function openView(selected, agentId, startLocalShell = true) {
  if (selected.disabled || selected.hidden) return;
  if (selected.id === 'web-dev-tab' && selected.dataset.enabled !== 'true') {
    window.dispatchEvent(new Event('board:web-dev-select'));
    return;
  }
  const view = selected.getAttribute('aria-controls');
  const showDevices = selected === devicesButton;
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active || (showDevices && tab === tabs[0]) ? 0 : -1;
    const sideTalk = view === 'web-preview-view' && tab.id === 'talk-tab' && !tab.hidden;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active && !sideTalk;
  }
  devices.hidden = !showDevices;
  if (showDevices) devicesButton.setAttribute('aria-current', 'page');
  else devicesButton.removeAttribute('aria-current');
  picker.hidden = terminal.hidden;
  if (picker.hidden) showOptions(false);
  else if (startLocalShell && !agentId && !driver && agentView.hidden && !hasTerminalSelection()) panes[0]?.openDriver('shell', 'Local shell');
  window.dispatchEvent(new CustomEvent('board:viewchange', { detail: { view, agentId } }));
}

devicesButton.addEventListener('click', () => {
  document.getElementById('boards-drawer').close();
  openView(devicesButton);
  devices.focus({ preventScroll: true });
});

for (const tab of tabs) {
  tab.addEventListener('click', () => openView(tab));
  tab.addEventListener('keydown', event => {
    const available = tabs.filter(item => !item.disabled && !item.hidden);
    const index = available.indexOf(tab);
    const targets = { ArrowLeft: available[(index + available.length - 1) % available.length],
      ArrowRight: available[(index + 1) % available.length], Home: available[0], End: available.at(-1) };
    const target = targets[event.key];
    if (!target) return;
    event.preventDefault();
    openView(target);
    target.focus();
  });
}

function saveLayout() {
  splits[layout] = sizes;
  try { localStorage.setItem(storageKey, JSON.stringify({ layout, splits })); } catch {}
}

function fractions(axis, count) {
  const previous = splits[layout]?.[axis];
  return Array.isArray(previous) && previous.length === count && previous.every(value => Number.isFinite(value) && value > 0)
    ? [...previous] : Array(count).fill(1 / count);
}

function renderTracks() {
  for (const axis of ['columns', 'rows']) {
    grid.style.setProperty('--terminal-' + axis, sizes[axis].map(value => 'minmax(0, ' + value + 'fr)').join(' 8px '));
  }
  for (const handle of grid.querySelectorAll('[data-axis]')) {
    const { axis, index } = handle.dataset;
    const first = sizes[axis][Number(index)];
    const second = sizes[axis][Number(index) + 1];
    handle.setAttribute('aria-valuenow', String(Math.round(first / (first + second) * 100)));
  }
}

function renderLayout(replace = false) {
  const [columns, rows, name] = layouts[layout];
  terminal.dataset.layout = layout;
  trigger.innerHTML = layoutIcon(columns, rows);
  trigger.setAttribute('aria-label', 'Terminal layout, ' + name);
  for (const choice of choices) choice.setAttribute('aria-pressed', String(choice.dataset.layout === layout));
  sizes = { columns: fractions('columns', columns), rows: fractions('rows', rows) };
  for (const item of panes.splice(replace ? 0 : rows * columns)) {
    item.dispose();
    item.pane.remove();
  }
  for (const handle of grid.querySelectorAll('[data-axis]')) handle.remove();
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = row * columns + column;
      if (panes[index]) {
        panes[index].place(row, column);
        continue;
      }
      const instance = terminalPane(row, column, index);
      panes.push(instance);
      grid.append(instance.pane);
      instance.map.board(boardModel, boardId, dashboardFrame, canCloseInDashboard);
      instance.restore();
    }
  }
  for (const [axis, count] of Object.entries({ columns, rows })) {
    for (let index = 0; index < count - 1; index += 1) {
      const handle = document.createElement('div');
      const vertical = axis === 'columns';
      handle.className = 'terminal-divider';
      handle.dataset.axis = axis;
      handle.dataset.index = index;
      handle.tabIndex = 0;
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-label', (vertical ? 'Column' : 'Row') + ' divider ' + (index + 1));
      handle.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
      handle.setAttribute('aria-valuemin', '0');
      handle.setAttribute('aria-valuemax', '100');
      handle.style.gridArea = vertical ? '1 / ' + (2 * index + 2) + ' / -1' : (2 * index + 2) + ' / 1 / auto / -1';
      grid.append(handle);
    }
  }
  renderTracks();
}

function divider(handle) {
  const { axis, index } = handle.dataset;
  const fractions = sizes[axis];
  const first = Number(index);
  const vertical = axis === 'columns';
  const extent = (vertical ? grid.clientWidth : grid.clientHeight) - 8 * (fractions.length - 1);
  return { first, fractions, extent: Math.max(1, extent), coordinate: vertical ? 'clientX' : 'clientY',
    start: fractions[first], pair: fractions[first] + fractions[first + 1] };
}

function resize(split, delta) {
  const minimum = Math.min(split.pair * 0.42, 88 / split.extent);
  const fraction = Math.max(minimum, Math.min(split.pair - minimum, split.start + delta / split.extent));
  split.fractions[split.first] = fraction;
  split.fractions[split.first + 1] = split.pair - fraction;
  renderTracks();
}

grid.addEventListener('pointerdown', event => {
  const handle = event.target.closest('[data-axis]');
  if (!handle || event.button !== 0 || drag) return;
  const split = divider(handle);
  handle.setPointerCapture(event.pointerId);
  handle.focus({ preventScroll: true });
  drag = { ...split, pointer: event.pointerId, origin: event[split.coordinate] };
  event.preventDefault();
});
grid.addEventListener('pointermove', event => {
  if (drag?.pointer === event.pointerId) resize(drag, event[drag.coordinate] - drag.origin);
});
grid.addEventListener('lostpointercapture', event => {
  if (drag?.pointer !== event.pointerId) return;
  drag = undefined;
  saveLayout();
});
grid.addEventListener('keydown', event => {
  const handle = event.target.closest('[data-axis]');
  if (!handle) return;
  const [back, forward] = handle.dataset.axis === 'columns' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  if (event.key !== back && event.key !== forward) return;
  event.preventDefault();
  resize(divider(handle), (event.key === back ? -1 : 1) * (event.shiftKey ? 48 : 16));
  saveLayout();
});

renderLayout();
