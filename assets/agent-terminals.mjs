import { terminalConnection } from './terminal-connection.mjs';
import { isAgent } from './model.mjs';

export function agentTerminals(container, onSelect) {
  const pane = container.querySelector('.terminal-pane');
  const status = pane.querySelector('.terminal-session-status');
  const list = container.querySelector('.agent-terminal-list');
  const buttons = new Map();
  let agents = new Map();
  let board;
  let selected;
  const connection = terminalConnection(pane, status, {
    onScreen(buffer) {
      const preview = buttons.get(selected)?.querySelector('pre');
      if (!preview) return;
      const end = buffer.baseY + buffer.cursorY;
      const lines = [];
      for (let index = Math.max(0, end - 3); index <= end; index += 1) {
        lines.push(buffer.getLine(index)?.translateToString(true) || '');
      }
      preview.textContent = lines.join('\n').trimEnd();
    },
  });

  function select(id, savedSettings, context) {
    const agent = agents.get(id);
    if (!agent) return;
    selected = id;
    container.toggleAttribute('data-agent-selected', true);
    pane.hidden = false;
    pane.setAttribute('aria-label', agent.title || 'Agent terminal');
    for (const [key, button] of buttons) button.hidden = key === id;
    return connection.open(board, agent, true, savedSettings, context, true);
  }

  function clear() {
    selected = undefined;
    pane.hidden = true;
    container.removeAttribute('data-agent-selected');
    connection.clear();
    for (const button of buttons.values()) button.hidden = false;
  }

  function setBoard(key, items) {
    agents = new Map(items.filter(isAgent).map(agent => [agent.id, agent]));
    if (board !== key) {
      clear();
      list.replaceChildren();
      buttons.clear();
    } else if (selected && !agents.has(selected)) clear();
    board = key;
    for (const [id, button] of buttons) {
      if (agents.has(id)) continue;
      button.remove();
      buttons.delete(id);
    }
    for (const [id, agent] of agents) {
      let button = buttons.get(id);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'agent-terminal-tile';
        const preview = document.createElement('pre');
        preview.setAttribute('aria-hidden', 'true');
        button.append(document.createElement('strong'), document.createElement('span'), preview);
        button.addEventListener('click', () => { void onSelect(id); });
        buttons.set(id, button);
        list.append(button);
      }
      const { agent_model, agent_requested_model, agent_status } = agent.values || {};
      button.firstElementChild.textContent = agent.title || 'Agent';
      button.children[1].textContent = [agent_status || 'Idle', agent_model || agent_requested_model].filter(Boolean).join(' · ');
      button.hidden = selected === id;
    }
    container.toggleAttribute('data-single-agent', agents.size === 1);
  }

  return { setBoard, select, overview: clear, hasTeam: () => agents.size > 1 };
}
