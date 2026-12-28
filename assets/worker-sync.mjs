import { workerRequest } from './worker-api.mjs';
import { drawingEditLimit, rootAgentId } from './model.mjs';
import { workerTreeChanges } from './worker-tree.mjs';

export function createWorkerSync({ getBoard, onChanges, onRoster, onError, request = workerRequest, interval = 1500 }) {
  let active;
  let lastError = '';
  const attachRun = new URL(location.href).searchParams.get('attach_run');
  const pendingAttach = /^[a-f0-9]{12}$/.test(attachRun || '') ? { run: attachRun } : undefined;

  async function poll(state) {
    const { signal } = state.controller;
    try {
      if (state.attach) {
        await request('/boards/' + encodeURIComponent(state.board) + '/attach', {
          data: { run: state.attach, parentAgent: rootAgentId }, signal
        });
        if (signal.aborted || active !== state) return;
        const url = new URL(location.href);
        if (url.searchParams.get('attach_run') === state.attach) {
          url.searchParams.delete('attach_run');
          history.replaceState(history.state, '', url);
        }
        state.attach = undefined;
      }
      const result = await request('/boards/' + encodeURIComponent(state.board), { signal });
      if (signal.aborted || active !== state || !Array.isArray(result.runs)) return;
      onRoster?.(state.board, result.runs);
      const changes = workerTreeChanges(getBoard(), result.runs);
      for (let offset = 0; offset < changes.items.length; offset += drawingEditLimit) {
        onChanges({ items: changes.items.slice(offset, offset + drawingEditLimit) });
      }
      lastError = '';
    } catch (error) {
      if (!signal.aborted && active === state) onRoster?.(state.board, []);
      if (!state.attach && (error.status === 401 || error.status === 403)) return;
      if (!signal.aborted && active === state && lastError !== error.message) {
        lastError = error.message;
        onError?.(error.message);
      }
    } finally {
      if (!signal.aborted && active === state) state.timer = setTimeout(() => poll(state), interval);
    }
  }

  return {
    activate(board) {
      if (active?.board === board) return;
      active?.controller.abort();
      clearTimeout(active?.timer);
      lastError = '';
      if (pendingAttach && !pendingAttach.board && board !== 'agent-tree-preview') pendingAttach.board = board;
      const attach = pendingAttach?.board === board && new URL(location.href).searchParams.get('attach_run') === pendingAttach.run ? pendingAttach.run : undefined;
      active = { board, controller: new AbortController(), attach };
      if (board !== 'agent-tree-preview') poll(active);
    },
    dispose() {
      active?.controller.abort();
      clearTimeout(active?.timer);
      active = undefined;
    }
  };
}
