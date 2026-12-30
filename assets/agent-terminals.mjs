import { terminalConnection } from './terminal-connection.mjs';
import { isAgent } from './model.mjs';
import { agentMinimap } from './agent-minimap.mjs';

export function agentTerminals(container, onSelect) {
  const pane = container.querySelector('.terminal-pane');
  const status = pane.querySelector('.terminal-session-status');
  const overview = container.querySelector('.agent-terminal-overview');
  const map = agentMinimap(overview, onSelect);
  let agents = new Map();
  let board;
  let selected;
  const connection = terminalConnection(pane, status);

  function select(id, savedSettings, context) {
    const agent = agents.get(id);
    if (!agent) return;
    selected = id;
    container.toggleAttribute('data-agent-selected', true);
    pane.hidden = false;
    pane.setAttribute('aria-label', agent.title || 'Agent terminal');
    map.selection(id);
    return connection.open(board, agent, true, savedSettings, context, true);
  }

  function clear() {
    selected = undefined;
    pane.hidden = true;
    container.removeAttribute('data-agent-selected');
    connection.clear();
    map.selection(undefined);
  }

  function setBoard(key, model, frame) {
    agents = new Map(model.items.filter(isAgent).map(agent => [agent.id, agent]));
    if (board !== key || (selected && !agents.has(selected))) clear();
    board = key;
    const links = model.items.filter(item => item.kind === 'arrow' && agents.has(item.from) && agents.has(item.to));
    map.board({ ...model, items: [...agents.values(), ...links] }, key, frame);
  }

  return { setBoard, select, overview: clear, dashboard: map.dashboard, hasTeam: () => agents.size > 1 };
}
