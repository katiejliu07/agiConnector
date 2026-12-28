import { agentCardSize, applyChanges, drawingEditLimit, isAgent, isId, rootAgentId } from './model.mjs';
import { layoutAgentTree } from './agent-tree-layout.mjs';

export const isManagedWorker = item => isAgent(item) && typeof item.values?.agent_run === 'string' && typeof item.values?.agent_worker === 'string';
export const workerActivity = worker => {
  if (worker.display_status === 'working' || worker.display_status === 'idle') return worker.display_status;
  if (worker.status === 'running' || worker.status === 'stopping') return 'working';
  return worker.status === 'queued' ? 'queued' : 'idle';
};
export function closeableWorkers(runs) {
  const finished = new Set(['done', 'failed', 'stopped']);
  return new Set(runs.flatMap(run => (run.workers || [])
    .filter(worker => finished.has(worker.status) && workerActivity(worker) === 'idle'
      && !worker.confirmation_pending && !worker.closed)
    .map(worker => workerKey(run.id, worker.id))));
}

export const canCloseAgent = (item, closeable) => isManagedWorker(item) && !item.values.agent_closed &&
  closeable.has(workerKey(item.values.agent_run, item.values.agent_worker));

export function dashboardItems(board, includeCleared = false) {
  const hidden = new Set(board.items.filter(item => item.id !== rootAgentId &&
    (item.values?.agent_closed || (!includeCleared && item.values?.dashboard_cleared))).map(item => item.id));
  return board.items.filter(item => !hidden.has(item.id) &&
    (item.kind !== 'arrow' || !hidden.has(item.from) && !hidden.has(item.to)));
}

const workerKey = (run, worker) => run + ':' + worker;

function availableId(preferred, occupied) {
  let result = preferred.slice(0, 74), index = 0;
  while (occupied.has(result)) result = preferred.slice(0, 68) + '-' + (++index);
  occupied.add(result);
  return result;
}

// Synchronize worker metadata and relationships. Positions are derived from the visible tree.
// Anchors, notes, sizes and unrelated drawing objects remain owned by the board.
export function workerTreeChanges(board, runs) {
  const byId = new Map(board.items.map(item => [item.id, item]));
  const occupied = new Set(byId.keys());
  const known = new Map(board.items.filter(isManagedWorker).map(item => [workerKey(item.values.agent_run, item.values.agent_worker), item]));
  const actions = [];
  const entries = [];
  const occupiedRows = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!isId(run?.id) || !isId(run.parentAgent) || !isAgent(byId.get(run.parentAgent)) || !Array.isArray(run.workers)) continue;
    for (const worker of run.workers) {
      if (!isId(worker?.id) || worker.parent && !isId(worker.parent)) continue;
      const key = workerKey(run.id, worker.id);
      if (entries.some(entry => entry.key === key)) continue;
      const existing = known.get(key);
      const itemId = existing?.id || availableId('ma-' + run.id + '-' + worker.id, occupied);
      const entry = { key, run, worker, existing, itemId };
      known.set(key, { id: itemId });
      entries.push(entry);
    }
  }

  // Resolve ancestors before descendants even if the API order changes.
  const pending = new Set(entries);
  for (let pass = 0; pending.size && pass <= entries.length; pass++) {
    let progress = false;
    for (const entry of pending) {
      const { run, worker, existing, itemId } = entry;
      const parentId = worker.parent ? known.get(workerKey(run.id, worker.parent))?.id : run.parentAgent;
      const parent = byId.get(parentId);
      if (!parent || !isAgent(parent)) continue;
      const rowKey = parentId;
      let row = occupiedRows.get(rowKey) || 0;
      const { width: w, height: h } = agentCardSize;
      const x = parent.x + parent.w + 100;
      let y = parent.y + row * (h + 32);
      if (!existing) {
        while ([...byId.values()].some(item => item.kind !== 'arrow' && x < item.x + item.w + 12 && x + w + 12 > item.x && y < item.y + item.h + 12 && y + h + 12 > item.y)) {
          y += h + 32;
          row++;
        }
      }
      occupiedRows.set(rowKey, row + 1);
      const unconfirmed = ['running', 'stopping', 'failed', 'stopped'].includes(worker.status);
      const effective = field => worker['active_' + field] || (unconfirmed ? undefined : worker[field]);
      const values = {
        ...(existing?.values || {}), agent_node: true, agent_managed: true,
        agent_run: run.id, agent_worker: worker.id,
        agent_provider: worker.provider === 'claude' ? 'claude' : 'codex',
        agent_status: workerActivity(worker),
        agent_closed: worker.closed === true,
        agent_model: typeof effective('model') === 'string' ? effective('model').slice(0, 120) : '',
        agent_requested_model: typeof worker.model === 'string' ? worker.model.slice(0, 120) : '',
        agent_effort: typeof effective('reasoning_effort') === 'string' ? effective('reasoning_effort') : '',
        agent_requested_effort: typeof worker.reasoning_effort === 'string' ? worker.reasoning_effort : '',
        agent_speed: typeof effective('speed') === 'string' ? effective('speed').slice(0, 20) : '',
        agent_requested_speed: typeof worker.speed === 'string' ? worker.speed : 'normal',
        agent_parent: parentId
      };
      delete values.agent_dashboard_hidden;
      const patch = { title: String(worker.title || 'Worker').slice(0, 120), values };
      if (!existing) Object.assign(patch, { kind: 'card', x, y, w, h });
      if (!existing || patch.title !== existing.title || JSON.stringify(values) !== JSON.stringify(existing.values)) {
        actions.push({ id: itemId, ...(!existing && { create: true }), patch });
      }
      const item = { ...existing, ...patch, id: itemId };
      byId.set(itemId, item);
      for (const previous of byId.values()) {
        if (previous.kind === 'arrow' && previous.to === itemId && previous.from !== parentId && previous.values?.agent_managed === true && previous.values.agent_run === run.id && previous.values.agent_worker === worker.id) {
          actions.push({ id: previous.id, remove: true });
          byId.delete(previous.id);
        }
      }
      const edge = [...byId.values()].find(item => item.kind === 'arrow' && item.from === parentId && item.to === itemId);
      if (!edge) {
        const edgeId = availableId('ma-link-' + run.id + '-' + worker.id, occupied);
        const patch = { kind: 'arrow', from: parentId, to: itemId, values: { agent_managed: true, agent_run: run.id, agent_worker: worker.id } };
        actions.push({ id: edgeId, create: true, patch });
        byId.set(edgeId, { ...patch, id: edgeId });
      }
      pending.delete(entry);
      progress = true;
    }
    if (!progress) break; // Missing parents or cycles must not create false links.
  }
  return { items: actions };
}

export function compactWorkerLayout(board) {
  const byId = new Map(board.items.map(item => [item.id, item]));
  const visible = dashboardItems(board);
  const visibleIds = new Set(visible.map(item => item.id));
  const layoutItems = visible.map(item => {
    if (!isManagedWorker(item)) return item;
    let parent = item.values.agent_parent;
    const checked = new Set([item.id]);
    // A hidden manager should not reserve a level or leave its visible
    // children at their old positions. Keep the saved lineage intact.
    while (parent && !visibleIds.has(parent) && !checked.has(parent)) {
      checked.add(parent);
      parent = byId.get(parent)?.values?.agent_parent;
    }
    if (!parent || checked.has(parent) || parent === item.values.agent_parent) return item;
    return { ...item, values: { ...item.values, agent_parent: parent } };
  });
  const changes = [];
  for (const [id, position] of layoutAgentTree(layoutItems)) {
    const node = byId.get(id);
    if (node.x !== position.x || node.y !== position.y) changes.push({ id, patch: position });
  }
  for (let offset = 0; offset < changes.length; offset += drawingEditLimit) {
    board = applyChanges(board, { items: changes.slice(offset, offset + drawingEditLimit) });
  }
  return board;
}
