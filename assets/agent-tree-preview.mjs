import { agentCardSize, cleanBoard, rootAgentId } from './model.mjs';

const { width: w, height: h } = agentCardSize;
const groups = [
  {
    id: 'research', title: 'Research', y: -360, branch: 'blue',
    workers: [['Source review', -480], ['Evidence check', -360], ['Synthesis', -240]]
  },
  {
    id: 'build', title: 'Build', y: 0, branch: 'pink',
    workers: [['Architecture', 0], ['Implementation', 120]]
  },
  {
    id: 'review', title: 'Review', y: 480, branch: 'mint',
    workers: [['Quality checks', 480], ['Delivery review', 600]]
  }
];

function agent(id, title, centerX, centerY, branch, parent = '') {
  return { id, title, kind: 'card', x: centerX - w / 2, y: centerY - h / 2, w, h, parent,
    values: { agent_node: true, agent_branch: branch } };
}

function edge(from, to, branch) {
  return { id: from + '-to-' + to, kind: 'arrow', from, to, values: { agent_branch: branch } };
}

export function previewAgentTree() {
  const items = [agent(rootAgentId, 'Root agent', 0, 0, '')];
  for (const group of groups) {
    const frame = group.id + '-group';
    const [, first] = group.workers[0];
    const [, last] = group.workers.at(-1);
    items.push({
      id: frame, title: group.title, kind: 'box',
      x: 1152 - w / 2 - 28, y: first - h / 2 - 43, w: w + 56, h: last - first + h + 61,
      values: { agent_group: true, agent_branch: group.branch }
    });
    items.push(agent(group.id, group.title + ' lead', 576, group.y, group.branch));
    items.push(edge(rootAgentId, group.id, group.branch));
    group.workers.forEach(([title, y], index) => {
      const workerId = group.id + '-' + (index + 1);
      items.push(agent(workerId, title, 1152, y, group.branch, frame));
      items.push(edge(group.id, workerId, group.branch));
    });
  }
  return { id: 'agent-tree-preview', board: cleanBoard({ name: 'Agent tree preview', items }) };
}
