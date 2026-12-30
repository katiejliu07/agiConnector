import { escapeHTML as esc, isAgent } from './model.mjs';
import { createBoardDrawing, drawingOrder } from './board-drawing.mjs';

let nextMap = 0;
const round = value => Math.round(value * 1000) / 1000;

export function agentMinimap(pane, selectAgent) {
  const map = document.createElement('div');
  map.className = 'agent-minimap';
  const arrowTip = 'minimap-arrow-' + ++nextMap;
  const gridId = 'minimap-grid-' + nextMap;
  map.innerHTML = `<svg tabindex="0" role="group" aria-label="Board minimap" viewBox="0 0 220 132">
    <defs><marker id="${arrowTip}" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="strokeWidth"><path d="M0 0L7 3.5L0 7Z" fill="context-stroke"></path></marker>
      <pattern id="${gridId}" class="minimap-grid" patternUnits="userSpaceOnUse" width="24" height="24">
        <circle cx="1" cy="1" r=".85"></circle>
      </pattern>
    </defs>
    <rect class="minimap-field" fill="url(#${gridId})" pointer-events="none"></rect>
    <g class="minimap-graph"></g>
  </svg>
  <div class="minimap-actions" role="group" aria-label="Minimap zoom">
    <button type="button" data-zoom="out" aria-label="Zoom minimap out">−</button>
    <button type="button" data-zoom="dashboard" aria-label="Match Dashboard view" title="Match Dashboard view">&#8599;</button>
    <button type="button" data-zoom="fit" aria-label="Fit minimap">⌂</button>
    <button type="button" data-zoom="in" aria-label="Zoom minimap in">+</button>
  </div>`;
  pane.append(map);
  const svg = map.querySelector('svg');
  const layer = map.querySelector('.minimap-graph');
  const field = svg.querySelector('.minimap-field');
  const grid = svg.querySelector('.minimap-grid');
  const dot = grid.querySelector('circle');
  let graph;
  let selected;
  let currentBoard;
  let fitted = { x: 0, y: 0, width: 220, height: 132 };
  let view = { ...fitted };
  let dashboardFrame;
  let followsDashboard = false;
  let drag;

  function position() {
    svg.setAttribute('viewBox', [view.x, view.y, view.width, view.height].map(round).join(' '));
    svg.style.aspectRatio = view.width + ' / ' + view.height;
    for (const key of ['x', 'y', 'width', 'height']) field.setAttribute(key, view[key]);
    if (dashboardFrame?.gridSpacing > 0) {
      grid.setAttribute('width', dashboardFrame.gridSpacing);
      grid.setAttribute('height', dashboardFrame.gridSpacing);
      dot.setAttribute('r', dashboardFrame.gridRadius);
      dot.setAttribute('cx', dashboardFrame.gridRadius / .85);
      dot.setAttribute('cy', dashboardFrame.gridRadius / .85);
    }
    if (dashboardFrame?.pixelWidth && svg.clientWidth) {
      svg.style.setProperty('--minimap-link-width', (1.7 * svg.clientWidth / dashboardFrame.pixelWidth) + 'px');
    }
  }

  function dashboard(frame, reset = false) {
    if (frame?.width > 0 && frame.height > 0) dashboardFrame = frame;
    if (reset) followsDashboard = true;
    if (!followsDashboard || !dashboardFrame) return;
    view = { ...dashboardFrame };
    position();
  }

  function point(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
  }

  function zoom(factor, at = { x: view.x + view.width / 2, y: view.y + view.height / 2 }) {
    followsDashboard = false;
    const minimum = Math.min(fitted.width / 14, view.width);
    const maximum = Math.max(fitted.width * 4, view.width);
    const width = Math.max(minimum, Math.min(maximum, view.width * factor));
    const ratio = width / view.width;
    view = { x: at.x + (view.x - at.x) * ratio, y: at.y + (view.y - at.y) * ratio, width, height: view.height * ratio };
    position();
  }

  function highlight() {
    for (const item of layer.querySelectorAll('[data-agent]')) {
      item.setAttribute('aria-pressed', String(item.dataset.agent === selected));
    }
  }

  function board(next, key, frame, canClose) {
    if (currentBoard === key && next === graph) { dashboard(frame); return; }
    const switched = key !== currentBoard;
    if (switched) followsDashboard = false;
    const previous = fitted;
    const wasFitted = view.x === previous.x && view.y === previous.y && view.width === previous.width && view.height === previous.height;
    graph = next;
    const nodes = graph.items;
    const byId = new Map(nodes.map(node => [node.id, node]));
    const { drawing, boundsOf } = createBoardDrawing(graph, byId, { arrowTip, canClose, showClose: false });
    const bounds = nodes.map(boundsOf);
    const left = (bounds.length ? Math.min(...bounds.map(item => item.left)) : 0) - 26;
    const top = (bounds.length ? Math.min(...bounds.map(item => item.top)) : 0) - 26;
    const right = (bounds.length ? Math.max(...bounds.map(item => item.right)) : 0) + 26;
    const bottom = (bounds.length ? Math.max(...bounds.map(item => item.bottom)) : 0) + 26;
    const width = Math.max(140, right - left, (bottom - top) / .6);
    const height = width * .6;
    fitted = { x: (left + right - width) / 2, y: (top + bottom - height) / 2, width, height };
    if (switched || wasFitted) view = { ...fitted };
    currentBoard = key;

    const focusedAgent = !switched && layer.contains(document.activeElement) ? document.activeElement.dataset.agent : undefined;
    layer.innerHTML = drawingOrder(nodes).map(item => {
      const mark = drawing(item);
      if (!isAgent(item)) return '<g class="vector-item">' + mark + '</g>';
      return `<g class="vector-item minimap-agent" role="button" tabindex="0" aria-label="${esc(item.title || 'Agent')}" data-agent="${esc(item.id)}">${mark}</g>`;
    }).join('');
    highlight();
    if (focusedAgent) layer.querySelector('[data-agent="' + CSS.escape(focusedAgent) + '"]')?.focus({ preventScroll: true });
    dashboard(frame);
    if (!followsDashboard || !dashboardFrame) position();
  }

  svg.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('[data-agent]')) return;
    drag = { id: event.pointerId, previous: point(event) };
    svg.setPointerCapture(event.pointerId);
  });
  svg.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const next = point(event);
    followsDashboard = false;
    view.x += drag.previous.x - next.x;
    view.y += drag.previous.y - next.y;
    position();
  });
  svg.addEventListener('lostpointercapture', () => { drag = undefined; });
  svg.addEventListener('wheel', event => {
    event.preventDefault();
    zoom(Math.exp(Math.max(-.45, Math.min(.45, event.deltaY * .005))), point(event));
  }, { passive: false });
  svg.addEventListener('click', event => {
    const agent = event.target.closest('[data-agent]');
    if (agent) selectAgent(agent.dataset.agent);
  });
  svg.addEventListener('keydown', event => {
    const agent = event.target.closest('[data-agent]');
    if (agent && ['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      selectAgent(agent.dataset.agent);
    }
  });
  map.querySelector('.minimap-actions').addEventListener('click', event => {
    const action = event.target.closest('[data-zoom]')?.dataset.zoom;
    if (action === 'in') zoom(.72);
    else if (action === 'out') zoom(1 / .72);
    else if (action === 'fit') { followsDashboard = false; view = { ...fitted }; position(); }
    else if (action === 'dashboard') dashboard(dashboardFrame, true);
  });

  return { board, dashboard, selection(key) { selected = key; highlight(); } };
}
