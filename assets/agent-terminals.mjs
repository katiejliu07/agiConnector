import { terminalConnection } from './terminal-connection.mjs';
import { isAgent } from './model.mjs';
import { agentMinimap } from './agent-minimap.mjs';
import { workerPath, workerRequest } from './worker-api.mjs';

export function agentTerminals(container, onSelect) {
  const pane = container.querySelector('.terminal-pane');
  const status = pane.querySelector('.terminal-session-status');
  const overview = container.querySelector('.agent-terminal-overview');
  const chooser = overview.querySelector('select');
  const parentButton = overview.querySelector('.agent-terminal-parent');
  const prompts = overview.querySelector('.agent-terminal-prompts');
  const dialog = container.querySelector('.agent-prompt-dialog');
  const heading = dialog.querySelector('h2');
  const list = dialog.querySelector('.agent-prompt-list');
  const empty = pane.querySelector('.agent-terminal-empty');
  const map = agentMinimap(overview, onSelect);
  let agents = new Map();
  let board;
  let selected;
  let request;
  const connection = terminalConnection(pane, status, { idle: '' });

  const parentOfSelection = () => agents.get(agents.get(selected)?.values?.agent_parent);
  function updateControls() {
    const parent = parentOfSelection();
    parentButton.hidden = !parent;
    parentButton.textContent = parent ? 'Go to ' + (parent.title || 'parent agent') : '';
    prompts.hidden = !agents.get(selected)?.values?.agent_worker;
    chooser.value = selected || '';
  }
  chooser.addEventListener('change', () => chooser.value ? onSelect(chooser.value) : clear());
  parentButton.addEventListener('click', () => {
    const parent = parentOfSelection();
    if (parent) onSelect(parent.id);
  });
  prompts.addEventListener('click', async () => {
    const agent = agents.get(selected);
    if (!agent?.values?.agent_worker) return;
    const controller = new AbortController();
    request = controller;
    heading.textContent = 'Sent prompts · ' + agent.title;
    list.textContent = 'Loading…';
    dialog.showModal();
    try {
      const path = workerPath(board, agent.values.agent_run, agent.values.agent_worker) + '/prompts';
      const { assignment, prompts: history } = await workerRequest(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      list.replaceChildren();
      const entries = history.length ? history : [{ stage: 'Saved assignment', content: assignment }];
      for (const entry of entries) {
        const title = document.createElement('h3');
        title.textContent = entry.stage;
        const content = document.createElement('pre');
        content.textContent = entry.content;
        list.append(title, content);
      }
    } catch (error) {
      if (!controller.signal.aborted) list.textContent = error.message;
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    request?.abort();
    list.replaceChildren();
  });

  function select(id, savedSettings, context) {
    const agent = agents.get(id);
    if (!agent) return;
    selected = id;
    empty.hidden = true;
    pane.setAttribute('aria-label', agent.title || 'Agent terminal');
    map.selection(id);
    updateControls();
    return connection.open(board, agent, true, savedSettings, context, true);
  }

  function clear() {
    selected = undefined;
    if (dialog.open) dialog.close();
    empty.hidden = false;
    pane.setAttribute('aria-label', 'Agent terminal');
    connection.clear();
    map.selection(undefined);
    updateControls();
  }

  function setBoard(key, model, frame) {
    agents = new Map(model.items.filter(isAgent).map(agent => [agent.id, agent]));
    if (board !== key || (selected && !agents.has(selected))) clear();
    board = key;
    const options = [...agents.values()].map(agent => new Option(agent.title || 'Agent', agent.id));
    if (chooser.options.length !== options.length + 1 || options.some((option, index) => {
      const existing = chooser.options[index + 1];
      return existing.value !== option.value || existing.text !== option.text;
    })) chooser.replaceChildren(chooser.options[0], ...options);
    const links = model.items.filter(item => item.kind === 'arrow' && agents.has(item.from) && agents.has(item.to));
    map.board({ ...model, items: [...agents.values(), ...links] }, key, frame);
    updateControls();
  }

  return { setBoard, select, dashboard: map.dashboard };
}
