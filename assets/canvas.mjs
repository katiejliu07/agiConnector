import { agentCardSize, escapeHTML as esc, id, isAgent, labelFor, palette, rootAgentId } from './model.mjs';
import { createBoardDrawing, drawingOrder, inkColor, strokePath } from './board-drawing.mjs';
import { createEraseGesture } from './eraser.mjs';
import { mountCanvasShortcuts } from './workspace-ui.mjs';

const $ = key => document.getElementById(key);
export const defaultInk = palette.at(-1);
const agentGrid = { x: agentCardSize.width + 36, y: agentCardSize.height + 48 };
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const line = points => points.map(point => point.join(',')).join(' ');
const isShape = item => !['arrow', 'ink'].includes(item.kind);
const center = bounds => ({ x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 });
const intersect = (a, b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
const between = (a, b) => ({ left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) });
const contains = (outer, inner) => outer.left <= inner.left && outer.right >= inner.right && outer.top <= inner.top && outer.bottom >= inner.bottom;
const toolIcons = {
  grip: '<path d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" stroke-width="3"></path>',
  select: '<path d="M5 3l13 10-6 .8-2.6 5.6z"></path>',
  lasso: '<path d="M7 16c-3-1-4-4-2-6 3-4 10-5 14-2 4 4-1 9-6 9-2 0-4-1-4-2 0-2 5-1 5 1s-3 4-5 3"></path>',
  pan: '<path d="M6 13V9a1 1 0 012 0v3-7a1 1 0 012 0v6-8a1 1 0 012 0v8-6a1 1 0 012 0v7l2-2a1.3 1.3 0 012 1l-2 6a4 4 0 01-4 3h-1a4 4 0 01-4-2z"></path>',
  pen: '<path d="M14 5l5 5M8 16l-3 3m5-2l9-9-3-3-9 9-.5 3.5z"></path>',
  eraser: '<path d="M6 16l-2-2a1.5 1.5 0 010-2l8-8a1.5 1.5 0 012 0l5 5a1.5 1.5 0 010 2l-6 6H7zM8 9l7 7M7 17h13"></path>',
  box: '<rect x="4" y="5" width="16" height="14" rx="2"></rect>',
  ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"></ellipse>',
  arrow: '<path d="M5 18L19 5m-8 0h8v8"></path>',
  text: '<path d="M5 6h14M12 6v13m-3 0h6"></path>'
};
const icon = tool => `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${toolIcons[tool]}</svg>`;

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [x, y] = polygon[i];
    const [px, py] = polygon[j];
    if ((y > point.y) !== (py > point.y) && point.x < (px - x) * (point.y - y) / (py - y) + x) inside = !inside;
  }
  return inside;
}

export function initCanvas({ onChange: persistChange, onSelect, onPlace, onPresence, onUndo, onRedo, onNotice, onAgentSettings, canClose, onCloseAgent, canEdit = () => true, onEdit = id => onSelect([id], true) }) {
  // Geometry and viewport math stay shared and unchanged; drawing permission is independent of terminal availability.
  const onChange = changes => { if (canEdit()) persistChange(changes); else onNotice('This board is view-only.'); };
  const stage = $('canvas-stage');
  const world = $('canvas-world');
  const itemLayer = $('canvas-items');
  const draftLayer = $('canvas-draft');
  const overlay = $('canvas-overlay');
  const peerLayer = $('canvas-peers');
  const grid = $('canvas-grid');
  const menu = $('context-menu');
  const wheel = $('quick-wheel');
  const dock = $('tool-dock');
  const boardMenu = $('board-menu');
  const dockTarget = $('dock-target');
  const dockPosition = $('dock-position');
  const dockActions = $('dock-actions');
  const palettePanel = $('tool-palette');
  const shortcuts = mountCanvasShortcuts(stage, {
    add: () => {
      if (!canEdit()) return;
      const selectedItem = selected.size === 1 ? lookup.get([...selected][0]) : null;
      const point = selectedItem ? { x: selectedItem.x + selectedItem.w + 72, y: selectedItem.y } : toWorld({ x: stage.clientWidth / 2, y: stage.clientHeight / 2 });
      onPlace({ kind: 'diagram', ...point, connectFrom: selectedItem?.id });
    },
    edit: () => { if (canEdit() && selected.size === 1) onEdit([...selected][0]); }
  });
  const toolButtons = [...dock.querySelectorAll('button[data-tool]'), ...shortcuts.buttons];
  const chooserButton = $('active-tool');
  const available = ['select', 'lasso', 'pan', 'pen', 'eraser', 'box', 'ellipse', 'arrow', 'text'];
  const edges = ['left', 'top', 'right', 'bottom'];
  const settings = { color: defaultInk, width: 3, erase: 'partial' };
  const selected = new Set();
  const viewports = new Map();
  const touches = new Map();
  let viewport = { x: 32, y: 34, scale: 1 };
  let workspaceId;
  let pendingAgentFit = false;
  let board = { items: [], types: [] };
  let items = [];
  let lookup = new Map();
  let graphics = createBoardDrawing(board, lookup, { canClose });
  const boundsOf = item => graphics.boundsOf(item);
  let peers = [];
  let tool = 'select';
  let gesture;
  let lastWorkerClick;
  let rightClick;
  let space = false;
  let hoveringDock = false;
  let pinnedDock = false;
  let menuFromDock = false;
  let dockDrag;
  let ignoreChooserClickUntil = 0;

  function screen(event) {
    const bounds = stage.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  const toWorld = p => ({ x: (p.x - viewport.x) / viewport.scale, y: (p.y - viewport.y) / viewport.scale });
  const toScreen = p => ({ x: p.x * viewport.scale + viewport.x, y: p.y * viewport.scale + viewport.y });

  function renderItems() {
    const ordered = drawingOrder(items);
    itemLayer.innerHTML = ordered.map(item =>
      `<g data-item="${esc(item.id)}" class="vector-item" aria-label="${esc(item.values?.diagram_title || item.title || labelFor(board, item))}">${graphics.drawing(item)}</g>`).join('');
    if (gesture?.mode === 'eraser') renderErasePreview(gesture);
    if (gesture?.mode === 'move') renderDraft(gesture);
    renderSelection();
    renderPeers();
  }

  function renderPeers() {
    peerLayer.innerHTML = peers.filter(peer => peer.x !== null && peer.y !== null).map(peer => {
      const point = toScreen(peer);
      const fill = inkColor(palette[Number.parseInt(peer.client.slice(0, 2), 16) % palette.length]);
      return `<g transform="translate(${point.x} ${point.y})"><path d="M0 0L3 17L7 11L14 9Z" fill="${fill}" stroke="var(--field)"></path><rect x="10" y="12" width="${peer.name.length * 7 + 14}" height="20" rx="6" fill="${fill}"></rect><text x="17" y="26" fill="var(--field)">${esc(peer.name)}</text></g>`;
    }).join('');
  }

  function renderSelection() {
    shortcuts.update(selected.size, canEdit());
    overlay.innerHTML = [...selected].map(itemId => {
      const item = lookup.get(itemId);
      if (!item || !items.includes(item)) return '';
      const b = boundsOf(item);
      const a = toScreen({ x: b.left, y: b.top });
      const z = toScreen({ x: b.right, y: b.bottom });
      const handles = selected.size === 1 && isShape(item)
        ? `<rect data-resize="${esc(itemId)}" class="resize-handle" x="${z.x - 4}" y="${z.y - 4}" width="11" height="11" rx="2"></rect>` : '';
      return `<rect class="selection-outline" x="${a.x - 3}" y="${a.y - 3}" width="${z.x - a.x + 6}" height="${z.y - a.y + 6}" rx="4"></rect>${handles}`;
    }).join('');
    const count = $('selection-count');
    const announcement = selected.size ? `${selected.size} selected` : '';
    if (count.textContent !== announcement) count.textContent = announcement;
  }

  function position() {
    world.setAttribute('transform', `translate(${viewport.x} ${viewport.y}) scale(${viewport.scale})`);
    const spacing = 24 * viewport.scale;
    const gridSize = spacing < 10 ? spacing * 8 : spacing > 64 ? spacing / 8 : spacing;
    grid.setAttribute('width', gridSize);
    grid.setAttribute('height', gridSize);
    grid.setAttribute('x', viewport.x);
    grid.setAttribute('y', viewport.y);
    $('canvas-zoom').textContent = `${Math.round(viewport.scale * 100)}%`;
    if (workspaceId) viewports.set(workspaceId, { ...viewport });
    renderSelection();
    renderPeers();
  }

  function zoom(factor, anchor = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 }) {
    const fixed = toWorld(anchor);
    viewport.scale = clamp(viewport.scale * factor, 0.015, 80);
    viewport.x = anchor.x - fixed.x * viewport.scale;
    viewport.y = anchor.y - fixed.y * viewport.scale;
    position();
  }

  function fit() {
    if (!items.length) {
      viewport = { x: 32, y: 34, scale: 1 };
    } else {
      const bounds = items.map(boundsOf);
      const left = Math.min(...bounds.map(b => b.left));
      const right = Math.max(...bounds.map(b => b.right));
      const top = Math.min(...bounds.map(b => b.top));
      const bottom = Math.max(...bounds.map(b => b.bottom));
      const scale = clamp(Math.min((stage.clientWidth - 100) / Math.max(right - left, 120), (stage.clientHeight - 100) / Math.max(bottom - top, 100)), 0.015, 1.4);
      viewport = { scale, x: (stage.clientWidth - scale * (left + right)) / 2, y: (stage.clientHeight - scale * (top + bottom)) / 2 };
    }
    position();
  }

  function select(list, notify = true) {
    selected.clear();
    list.filter(itemId => lookup.has(itemId)).forEach(itemId => selected.add(itemId));
    renderSelection();
    if (notify) onSelect([...selected]);
    onPresence({ selected: [...selected] });
  }

  function removeSelected() {
    if (!selected.size) return;
    // Connected arrows cannot survive their endpoint: keeping them would leave a misleading edge at stale coordinates.
    const removed = new Set([...selected, ...board.items.filter(item => item.kind === 'arrow' && (selected.has(item.from) || selected.has(item.to))).map(item => item.id)]);
    const removals = [...removed].map(itemId => ({ id: itemId, remove: true }));
    const detached = board.items.filter(item => selected.has(item.parent) && !selected.has(item.id))
      .map(item => ({ id: item.id, patch: { parent: '' } }));
    onChange({ items: [...removals, ...detached] });
    select([]);
  }

  function setTool(next) {
    if (!available.includes(next) || !canEdit() && !['select', 'lasso', 'pan'].includes(next)) return;
    tool = next;
    stage.dataset.tool = next;
    for (const button of toolButtons) button.setAttribute('aria-pressed', String(button.dataset.tool === next));
    updateDockIcon(dock.classList.contains('is-expanded'));
  }

  function updateDockIcon(open) {
    const glyph = open ? 'grip' : tool;
    const container = $('active-tool-icon');
    if (container.dataset.glyph !== glyph) {
      container.dataset.glyph = glyph;
      container.innerHTML = icon(glyph);
    }
    chooserButton.setAttribute('aria-label', open ? 'Move toolbar or hide tools' : `${tool.charAt(0).toUpperCase() + tool.slice(1)}. Choose tool`);
  }

  function updateDock() {
    const open = !dockDrag?.started && (hoveringDock || pinnedDock || menuFromDock || !boardMenu.hidden);
    dock.classList.toggle('is-expanded', open);
    dockActions.hidden = !open;
    palettePanel.hidden = !open;
    chooserButton.setAttribute('aria-expanded', String(open));
    updateDockIcon(open);
  }

  function setDockEdge(edge, persist = false) {
    if (!edges.includes(edge)) edge = 'left';
    dock.dataset.edge = edge;
    dockPosition.value = edge;
    for (const track of [palettePanel, dockActions]) {
      track.scrollLeft = 0;
      track.scrollTop = 0;
    }
    if (persist) {
      try { localStorage.setItem('lambda.board.dock', edge); } catch {}
      $('dock-announcement').textContent = `Toolbar docked at the ${edge} edge.`;
    }
  }

  function nearestEdge(x, y, bounds) {
    const positions = [x, y, bounds.width - x, bounds.height - y];
    return edges[positions.indexOf(Math.min(...positions))];
  }

  function releaseDock(event, cancelled = false) {
    if (dockDrag?.id !== event.pointerId) return;
    const moved = dockDrag.started;
    dockDrag = null;
    if (!moved) return;
    ignoreChooserClickUntil = performance.now() + 250;
    if (!cancelled) {
      const bounds = $('canvas-view').getBoundingClientRect();
      setDockEdge(nearestEdge(event.clientX - bounds.left, event.clientY - bounds.top, bounds), true);
    }
    dockTarget.hidden = true;
    dock.classList.remove('is-dragging');
    dock.style.removeProperty('--dock-drag-x');
    dock.style.removeProperty('--dock-drag-y');
    hoveringDock = false;
    updateDock();
  }

  function moveTargets() {
    const targets = new Set(selected);
    let size;
    do {
      size = targets.size;
      for (const item of board.items) if (targets.has(item.parent)) targets.add(item.id);
    } while (size < targets.size);
    return targets;
  }

  function containerFor(item, excluded = new Set()) {
    if (!isShape(item)) return '';
    const bounds = boundsOf(item);
    return board.items.filter(box => box.kind === 'box' && box.id !== item.id && !excluded.has(box.id) &&
      box.w > (item.w || 24) && box.h > (item.h || 24) && contains(boundsOf(box), bounds))
      .sort((a, b) => a.w * a.h - b.w * b.h)[0]?.id || '';
  }

  function moveDelta(current) {
    return { x: current.end.x - current.start.x, y: current.end.y - current.start.y };
  }

  function snapAgentMove(delta, anchor) {
    if (!anchor) return delta;
    const x = anchor.x + anchor.w / 2;
    const y = anchor.y + anchor.h / 2;
    return {
      x: Math.round((x + delta.x) / agentGrid.x) * agentGrid.x - x,
      y: Math.round((y + delta.y) / agentGrid.y) * agentGrid.y - y
    };
  }

  function renderDraft(current) {
    if (current.mode === 'move') {
      const { x: dx, y: dy } = moveDelta(current);
      for (const element of itemLayer.children) {
        if (current.targets.has(element.dataset.item)) element.setAttribute('transform', `translate(${dx} ${dy})`);
      }
      const anchor = current.agentAnchor;
      if (anchor && Math.hypot(dx, dy) * viewport.scale >= 3) {
        const snapped = snapAgentMove({ x: dx, y: dy }, anchor);
        draftLayer.innerHTML = `<rect class="agent-drop-preview" x="${anchor.x + snapped.x}" y="${anchor.y + snapped.y}" width="${anchor.w}" height="${anchor.h}" rx="9"></rect>`;
      } else if (draftLayer.firstChild) draftLayer.replaceChildren();
      return;
    }
    if (current.mode === 'box-select') {
      const b = between(current.start, current.end);
      draftLayer.innerHTML = `<rect class="marquee" x="${b.left}" y="${b.top}" width="${b.right - b.left}" height="${b.bottom - b.top}"></rect>`;
      return;
    }
    if (current.mode === 'lasso') {
      draftLayer.innerHTML = `<polygon class="marquee" points="${line(current.points)}"></polygon>`;
      return;
    }
    if (current.mode === 'eraser') {
      draftLayer.innerHTML = `<circle class="eraser-brush" cx="${current.end.x}" cy="${current.end.y}" r="${current.radius}"></circle>`;
      return;
    }
    const item = fromGesture(current);
    if (item) draftLayer.innerHTML = graphics.drawing(item);
  }

  function fromGesture(current) {
    const { start, end, mode } = current;
    const b = between(start, end);
    const base = { id: current.newId, kind: mode, title: '', color: settings.color, width: settings.width, points: [], x: b.left, y: b.top, w: Math.max(24, b.right - b.left), h: Math.max(24, b.bottom - b.top) };
    if (mode === 'ink') return { ...base, kind: 'ink', points: current.points };
    if (mode === 'arrow') return { ...base, x: start.x, y: start.y, x2: end.x, y2: end.y, from: current.from, to: current.to };
    if (mode === 'box' || mode === 'ellipse') return base;
    if (mode === 'resize') return { ...lookup.get(current.target), w: Math.max(70, end.x - current.item.x), h: Math.max(38, end.y - current.item.y) };
    return null;
  }

  function currentStroke(original) {
    const item = lookup.get(original.id);
    if (item?.kind !== 'ink' || item.width !== original.width || item.points.length !== original.points.length) return null;
    return item.points === original.points || item.points.every(([x, y], i) => x === original.points[i][0] && y === original.points[i][1]) ? item : null;
  }

  function renderErasePreview(current) {
    for (const element of itemLayer.children) {
      const hit = current.eraser.hits.get(element.dataset.item);
      if (!hit) continue;
      const item = currentStroke(hit.item);
      if (!item) continue;
      const { kept, removed } = hit;
      const remaining = kept.map(points => `<path d="${strokePath(points)}" fill="none" stroke="${inkColor(item.color)}" stroke-width="${item.width}" stroke-linecap="round" stroke-linejoin="round"></path>`);
      const marked = removed.map(points => `<path class="erase-ghost" d="${strokePath(points)}" stroke-width="${Math.max(item.width, 2 / viewport.scale)}"></path>`);
      element.innerHTML = [...remaining, ...marked].join('');
    }
  }

  function commitErase(current) {
    const operations = [];
    for (const hit of current.eraser.hits.values()) {
      const item = currentStroke(hit.item);
      if (!item) continue;
      if (!hit.kept.length) {
        operations.push({ id: item.id, remove: true });
        continue;
      }
      let first = true;
      for (const points of hit.kept) {
        // Keep storage-sized fragments joined at shared endpoints.
        for (let start = 0; start < points.length; start += 3499) {
          if (start && start === points.length - 1) break;
          const fragment = points.slice(start, start + 3500);
          if (first) {
            operations.push({ id: item.id, patch: { points: fragment } });
            first = false;
          } else {
            operations.push({ id: id(), create: true, patch: { ...item, points: fragment } });
          }
        }
      }
    }
    const itemCount = board.items.length + operations.filter(operation => operation.create).length -
      operations.filter(operation => operation.remove).length;
    if (itemCount > 1200 || operations.length > 1200) {
      onNotice('This erase would exceed the drawing limit. Try a smaller area or Whole stroke mode.');
      return;
    }
    if (operations.length) onChange({ items: operations });
  }

  function finish(current, event) {
    if (current.mode === 'box-select' || current.mode === 'lasso') {
      if (distance(current.start, current.end) * viewport.scale < 4 && current.points.length < 4) return;
      const b = between(current.start, current.end);
      const found = items.filter(item => {
        const bounds = boundsOf(item);
        if (current.mode === 'box-select') return item.kind === 'box' ? contains(b, bounds) : intersect(b, bounds);
        return [center(bounds), { x: bounds.left, y: bounds.top }, { x: bounds.right, y: bounds.bottom }].some(p => pointInPolygon(p, current.points));
      }).map(item => item.id);
      select([...current.initial, ...found]);
    } else if (current.mode === 'move') {
      const delta = moveDelta(current);
      if (Math.hypot(delta.x, delta.y) * viewport.scale < 3) return;
      const { x: dx, y: dy } = snapAgentMove(delta, current.agentAnchor);
      if (!dx && !dy) return;
      const changes = [...current.targets].flatMap(itemId => {
        const item = lookup.get(itemId);
        if (!item) return [];
        const patch = { x: item.x + dx, y: item.y + dy };
        if (item.kind === 'ink') patch.points = item.points.map(([x, y]) => [x + dx, y + dy]);
        if (item.kind === 'arrow') Object.assign(patch, { x2: item.x2 + dx, y2: item.y2 + dy });
        if (isShape(item) && !current.targets.has(item.parent)) patch.parent = containerFor({ ...item, ...patch }, current.targets);
        return [{ id: itemId, patch }];
      });
      onChange({ items: changes });
    } else if (current.mode === 'eraser') {
      commitErase(current);
    } else if (current.mode === 'text') {
      onPlace({ kind: 'text', x: current.start.x, y: current.start.y, color: settings.color });
    } else if (current.mode === 'resize') {
      const item = fromGesture(current);
      onChange({ items: [{ id: item.id, patch: { w: item.w, h: item.h } }] });
    } else if (['ink', 'box', 'ellipse', 'arrow'].includes(current.mode)) {
      if (current.mode === 'arrow') current.to = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-item]')?.dataset.item || '';
      if (current.from === current.to) current.to = '';
      if (current.mode !== 'ink' && distance(current.start, current.end) * viewport.scale < 4) return;
      const item = fromGesture(current);
      item.parent = containerFor(item);
      const operations = [{ id: item.id, create: true, patch: item }];
      if (item.kind === 'box') {
        const inside = board.items.filter(candidate => isShape(candidate) && candidate.w < item.w && candidate.h < item.h &&
          contains(boundsOf(item), boundsOf(candidate)) &&
          (!candidate.parent || candidate.parent === item.parent));
        for (const candidate of inside) operations.push({ id: candidate.id, patch: { parent: item.id } });
      }
      onChange({ items: operations });
      if (current.mode !== 'ink' && tool !== 'pen') select([item.id]);
    }
  }

  function wheelPosition(element, x, y) {
    const halfWidth = element.offsetWidth / 2 + 8;
    const halfHeight = element.offsetHeight / 2 + 8;
    element.style.left = `${clamp(x, halfWidth, window.innerWidth - halfWidth)}px`;
    element.style.top = `${clamp(y, halfHeight, window.innerHeight - halfHeight)}px`;
  }

  function wheelAction(current) {
    const dx = current.last.x - current.origin.x;
    const dy = current.last.y - current.origin.y;
    if (Math.hypot(dx, dy) < 20) return '';
    if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? 'undo' : 'redo';
    return dy < 0 ? 'pen' : 'eraser';
  }

  function openMenu(x, y, fromDock = false, keyboard = false) {
    menuFromDock = fromDock;
    updateDock();
    $('context-title').textContent = selected.size ? `${selected.size} selected` : `${tool.charAt(0).toUpperCase() + tool.slice(1)} settings`;
    const erasing = tool === 'eraser';
    $('eraser-settings').hidden = !erasing;
    $('context-colors').hidden = erasing;
    $('stroke-settings').hidden = erasing;
    $('context-undo').disabled = $('undo-edit').disabled;
    $('context-redo').disabled = $('redo-edit').disabled;
    menu.hidden = false;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    if (fromDock) {
      const button = $('tool-settings').getBoundingClientRect();
      const edge = dock.dataset.edge;
      x = edge === 'right' ? button.left - width - 8 : edge === 'left' ? button.right + 8 : button.left;
      y = edge === 'bottom' ? button.top - height - 8 : edge === 'top' ? button.bottom + 8 : button.top;
    } else y -= height + 8;
    menu.style.left = `${clamp(x, 8, window.innerWidth - width - 8)}px`;
    menu.style.top = `${clamp(y, 8, window.innerHeight - height - 8)}px`;
    if (keyboard) menu.querySelector(erasing ? 'input[name="erase-mode"]:checked' : '#context-colors [aria-pressed="true"]')?.focus();
  }

  function closeMenu() {
    if (menu.hidden) return;
    menu.hidden = true;
    menuFromDock = false;
    updateDock();
  }

  stage.addEventListener('click', event => {
    const dismiss = event.target.closest('[data-close-agent]');
    if (dismiss) onCloseAgent(dismiss.dataset.closeAgent);
  });
  stage.addEventListener('keydown', event => {
    const dismiss = event.target.closest('[data-close-agent]');
    if (!dismiss || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    onCloseAgent(dismiss.dataset.closeAgent);
  });
  stage.addEventListener('pointerdown', event => {
    if (event.target.closest('[data-close-agent]')) return;
    const p = screen(event);
    const point = toWorld(p);
    if (event.button === 2) {
      event.preventDefault();
      closeMenu();
      const target = event.target.closest('[data-item]')?.dataset.item;
      if (target && !selected.has(target)) select([target]);
      const origin = { x: event.clientX, y: event.clientY };
      rightClick = { origin, last: origin, held: false, timer: setTimeout(() => {
        if (!rightClick) return;
        rightClick.held = true;
        wheel.hidden = false;
        wheelPosition(wheel, origin.x, origin.y);
      }, 270) };
      stage.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0 && event.button !== 1) return;
    if (event.pointerType === 'touch') {
      touches.set(event.pointerId, p);
      if (touches.size === 2) {
        const [a, b] = [...touches.values()];
        gesture = { mode: 'pinch', distance: distance(a, b), center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
        draftLayer.innerHTML = '';
        renderItems();
        stage.setPointerCapture(event.pointerId);
        return;
      }
    }
    closeMenu();
    stage.focus({ preventScroll: true });
    const target = event.target.closest('[data-item]')?.dataset.item;
    const resize = event.target.closest('[data-resize]')?.dataset.resize;
    const multi = event.shiftKey || event.metaKey || event.ctrlKey;
    let mode = tool;
    const initial = multi ? [...selected] : [];
    if (space || event.button === 1) mode = 'pan';
    else if (resize) mode = 'resize';
    else if (mode === 'select' && target) {
      if (multi) {
        select(selected.has(target) ? [...selected].filter(value => value !== target) : [...selected, target]);
        if (!selected.has(target)) return;
      } else if (!selected.has(target)) select([target]);
      mode = 'move';
    } else if (mode === 'select') {
      if (!multi) select([]);
      mode = 'box-select';
    } else if (mode === 'pen') mode = 'ink';
    if (mode === 'lasso' && !multi) select([]);
    gesture = { mode, start: point, end: point, screen: p, previous: { ...viewport }, initial, points: [[point.x, point.y]], newId: id(), from: target || '', target: resize, item: lookup.get(resize) };
    if (mode === 'move') {
      gesture.targets = moveTargets();
      const grabbed = lookup.get(target);
      gesture.agentAnchor = isAgent(grabbed) ? grabbed : [...gesture.targets].map(key => lookup.get(key)).find(isAgent);
    }
    if (mode === 'eraser') {
      gesture.radius = 14 / viewport.scale;
      gesture.eraser = createEraseGesture(items, gesture.radius, settings.erase === 'stroke');
      gesture.eraser.extend(point, point);
      renderErasePreview(gesture);
      renderDraft(gesture);
    }
    stage.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  stage.addEventListener('pointermove', event => {
    if (rightClick) {
      rightClick.last = { x: event.clientX, y: event.clientY };
      if (rightClick.held) wheel.querySelectorAll('[data-wheel]').forEach(el => el.classList.toggle('active', el.dataset.wheel === wheelAction(rightClick)));
      return;
    }
    const p = screen(event);
    const point = toWorld(p);
    onPresence({ x: point.x, y: point.y });
    if (touches.has(event.pointerId)) touches.set(event.pointerId, p);
    if (!gesture) return;
    if (gesture.mode === 'pinch') {
      if (touches.size < 2) return;
      const [a, b] = [...touches.values()];
      const nextCenter = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      viewport.x += nextCenter.x - gesture.center.x;
      viewport.y += nextCenter.y - gesture.center.y;
      const nextDistance = distance(a, b);
      zoom(nextDistance / Math.max(gesture.distance, 1), nextCenter);
      gesture.distance = nextDistance;
      gesture.center = nextCenter;
    } else if (gesture.mode === 'pan') {
      viewport.x = gesture.previous.x + p.x - gesture.screen.x;
      viewport.y = gesture.previous.y + p.y - gesture.screen.y;
      position();
    } else {
      if (gesture.mode === 'eraser' && gesture.eraser.extend(gesture.end, point)) renderErasePreview(gesture);
      gesture.end = point;
      if (['lasso', 'ink'].includes(gesture.mode)) {
        const last = gesture.points.at(-1);
        const segments = clamp(Math.ceil(distance({ x: last[0], y: last[1] }, point) * viewport.scale / 2), 1, 128);
        for (let i = 1; i <= segments && gesture.points.length < 3500; i++) {
          gesture.points.push([last[0] + (point.x - last[0]) * i / segments, last[1] + (point.y - last[1]) * i / segments]);
        }
      }
      renderDraft(gesture);
    }
  });

  function stop(event, cancelled) {
    touches.delete(event.pointerId);
    if (rightClick) {
      const current = rightClick;
      clearTimeout(current.timer);
      rightClick = null;
      wheel.hidden = true;
      if (cancelled) return;
      if (current.held) {
        const action = wheelAction(current);
        if (action === 'undo') onUndo();
        else if (action === 'redo') onRedo();
        else if (action) setTool(action);
      } else openMenu(current.origin.x, current.origin.y);
      return;
    }
    if (!gesture) return;
    const current = gesture;
    gesture = null;
    draftLayer.innerHTML = '';
    let openWorker;
    let configureAgent;
    if (!cancelled && !['pinch', 'pan'].includes(current.mode)) {
      const point = toWorld(screen(event));
      if (current.mode === 'eraser') current.eraser.extend(current.end, point);
      current.end = point;
      const worker = lookup.get(current.from);
      if (onAgentSettings && ['move', 'ink'].includes(current.mode) && isAgent(worker)
          && event.button === 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey
          && distance(current.start, point) * viewport.scale < 3) {
        configureAgent = worker.id;
        select([worker.id]);
      }
      const shortClick = current.mode === 'move' && worker?.values?.agent_managed === true
        && selected.size === 1 && event.button === 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey
        && distance(current.start, point) * viewport.scale < 3;
      if (shortClick && lastWorkerClick?.id === worker.id && event.timeStamp - lastWorkerClick.time < 450) {
        openWorker = worker.id;
      }
      lastWorkerClick = shortClick && !openWorker ? { id: worker.id, time: event.timeStamp } : undefined;
      if (!configureAgent || current.mode !== 'ink') finish(current, event);
    } else {
      lastWorkerClick = undefined;
    }
    renderItems();
    if (configureAgent) onAgentSettings(configureAgent);
    else if (openWorker) onSelect([openWorker], true);
  }

  document.addEventListener('pointerdown', () => stage.classList.add('pointer-focus'), { capture: true });
  document.addEventListener('keydown', event => {
    if (event.key === 'Tab') stage.classList.remove('pointer-focus');
  }, { capture: true });
  stage.addEventListener('pointerup', event => stop(event, false));
  stage.addEventListener('pointercancel', event => stop(event, true));
  stage.addEventListener('pointerleave', () => onPresence({ x: null, y: null }));
  stage.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (event.button === 0 && event.clientX === 0 && event.clientY === 0) {
      const rect = stage.getBoundingClientRect();
      openMenu(rect.left + 30, rect.top + 85, false, true);
    }
  });
  stage.addEventListener('dblclick', event => {
    // Pointer capture during selection can retarget the double-click to the
    // stage. Resolve the card under the pointer before opening its live view.
    const target = event.target.closest('[data-item]')?.dataset.item
      || document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-item]')?.dataset.item;
    if (target && tool === 'select' && lookup.get(target)?.values?.agent_managed !== true) onSelect([target], true);
  });
  stage.addEventListener('wheel', event => {
    event.preventDefault();
    zoom(Math.exp(-clamp(event.deltaY, -180, 180) * 0.004), screen(event));
  }, { passive: false });

  $('canvas-view').addEventListener('keydown', event => {
    if (event.target !== stage) return;
    const keys = { v: 'select', l: 'lasso', h: 'pan', p: 'pen', e: 'eraser', b: 'box', o: 'ellipse', a: 'arrow', t: 'text' };
    const key = event.key.toLowerCase();
    if (event.key === ' ') { space = true; event.preventDefault(); }
    else if ((event.metaKey || event.ctrlKey) && key === 'a') { event.preventDefault(); select(items.map(item => item.id)); }
    else if ((event.metaKey || event.ctrlKey) && key === 'z') { event.preventDefault(); if (event.shiftKey) onRedo(); else onUndo(); }
    else if ((event.metaKey || event.ctrlKey) && key === 'y') { event.preventDefault(); onRedo(); }
    else if (keys[key] && !event.metaKey && !event.ctrlKey) setTool(keys[key]);
    else if (key === 'delete' || key === 'backspace') { event.preventDefault(); removeSelected(); }
    else if (key === 'escape') {
      closeMenu();
      if (gesture?.mode === 'eraser') {
        stop(event, true);
        event.preventDefault();
      } else select([]);
    }
    else if (key === 'enter' && selected.size === 1) onSelect([...selected], true);
    else if (key === 'f') fit();
    else if (['+', '='].includes(key)) zoom(1.25);
    else if (key === '-') zoom(0.8);
    else if (key === 'contextmenu' || (key === 'f10' && event.shiftKey)) {
      event.preventDefault(); const rect = stage.getBoundingClientRect(); openMenu(rect.left + 30, rect.top + 85, false, true);
    }
  });
  window.addEventListener('keyup', event => { if (event.key === ' ') space = false; });
  window.addEventListener('blur', () => { space = false; });
  for (const button of toolButtons) {
    button.insertAdjacentHTML('afterbegin', icon(button.dataset.tool));
    button.addEventListener('click', () => {
      setTool(button.dataset.tool);
      pinnedDock = false;
      updateDock();
      stage.focus();
    });
  }
  chooserButton.addEventListener('click', event => {
    if (performance.now() < ignoreChooserClickUntil) return;
    if (hoveringDock && event.detail !== 0) return;
    pinnedDock = !pinnedDock;
    updateDock();
    if (pinnedDock && event.detail === 0) toolButtons.find(button => button.dataset.tool === tool)?.focus();
  });
  try { setDockEdge(localStorage.getItem('lambda.board.dock')); } catch { setDockEdge('left'); }
  dockPosition.addEventListener('change', () => setDockEdge(dockPosition.value, true));
  chooserButton.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const rect = chooserButton.getBoundingClientRect();
    dockDrag = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top, started: false
    };
  });
  chooserButton.addEventListener('dragstart', event => event.preventDefault());
  document.addEventListener('pointermove', event => {
    if (dockDrag?.id !== event.pointerId) return;
    if (!dockDrag.started && Math.hypot(event.clientX - dockDrag.x, event.clientY - dockDrag.y) < 6) return;
    if (!dockDrag.started) {
      dockDrag.started = true;
      pinnedDock = false;
      closeMenu();
      dock.classList.add('is-dragging');
      chooserButton.setPointerCapture(event.pointerId);
      updateDock();
      dockTarget.hidden = false;
    }
    const bounds = $('canvas-view').getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const insetX = (dock.offsetWidth - chooserButton.offsetWidth) / 2;
    const insetY = (dock.offsetHeight - chooserButton.offsetHeight) / 2;
    dock.style.setProperty('--dock-drag-x', `${clamp(x - dockDrag.offsetX - insetX, 0, bounds.width - dock.offsetWidth)}px`);
    dock.style.setProperty('--dock-drag-y', `${clamp(y - dockDrag.offsetY - insetY, 0, bounds.height - dock.offsetHeight)}px`);
    dockTarget.dataset.edge = nearestEdge(x, y, bounds);
  });
  document.addEventListener('pointerup', event => releaseDock(event));
  document.addEventListener('pointercancel', event => releaseDock(event, true));
  dock.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return;
    hoveringDock = true;
    updateDock();
  });
  dock.addEventListener('pointerleave', event => {
    if (event.pointerType !== 'mouse') return;
    hoveringDock = false;
    updateDock();
  });
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    dock.addEventListener('pointermove', event => {
      const rect = dock.getBoundingClientRect();
      dock.style.setProperty('--light-x', `${Math.round((event.clientX - rect.left) / rect.width * 100)}%`);
      dock.style.setProperty('--light-y', `${Math.round((event.clientY - rect.top) / rect.height * 100)}%`);
    });
  }
  dock.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !boardMenu.hidden) return;
    event.preventDefault();
    hoveringDock = false;
    pinnedDock = false;
    closeMenu();
    updateDock();
    chooserButton.focus();
  });
  dock.addEventListener('focusout', event => {
    if (dock.contains(event.relatedTarget) || menu.contains(event.relatedTarget)) return;
    pinnedDock = false;
    updateDock();
  });
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target) && !$('tool-settings').contains(event.target)) closeMenu();
    if (!dock.contains(event.target) && !menu.contains(event.target)) {
      pinnedDock = false;
      updateDock();
    }
  });
  $('tool-settings').addEventListener('click', event => {
    if (!menu.hidden && menuFromDock) closeMenu();
    else {
      openMenu(0, 0, true, event.detail === 0);
    }
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    const restoreDock = menuFromDock;
    closeMenu();
    (restoreDock ? chooserButton : stage).focus();
  });
  $('zoom-out').addEventListener('click', () => zoom(0.8));
  $('zoom-in').addEventListener('click', () => zoom(1.25));
  $('canvas-zoom').addEventListener('click', () => zoom(1 / viewport.scale));
  $('fit-canvas').addEventListener('click', fit);
  $('undo-edit').addEventListener('click', onUndo);
  $('redo-edit').addEventListener('click', onRedo);
  $('context-undo').addEventListener('click', () => { closeMenu(); onUndo(); });
  $('context-redo').addEventListener('click', () => { closeMenu(); onRedo(); });
  $('context-colors').innerHTML = [...palette].reverse().map(color =>
    `<button type="button" class="swatch" data-color="${color}" aria-label="${['Green', 'Red', 'Blue', 'Amber', 'Purple', 'Ink'][palette.indexOf(color)]}" aria-pressed="${color === defaultInk}"></button>`).join('');
  // CSSOM keeps swatches compatible with the external board's strict style-src policy.
  for (const button of $('context-colors').querySelectorAll('[data-color]')) button.style.setProperty('--swatch', inkColor(button.dataset.color));
  $('context-colors').addEventListener('click', event => {
    const color = event.target.dataset.color;
    if (!palette.includes(color)) return;
    settings.color = color;
    $('tool-settings').style.setProperty('--tool-ink', inkColor(color));
    $('context-colors').querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.color === color)));
    if (selected.size) onChange({ items: [...selected].map(itemId => ({ id: itemId, patch: { color } })) });
  });
  $('stroke-width').addEventListener('change', event => {
    settings.width = Number(event.target.value);
    if (selected.size) onChange({ items: [...selected].map(itemId => ({ id: itemId, patch: { width: settings.width } })) });
  });
  $('eraser-settings').addEventListener('change', event => { settings.erase = event.target.value; });
  for (const action of ['pen', 'eraser', 'undo', 'redo']) {
    const glyph = action === 'undo' || action === 'redo' ? $(action + '-edit').innerHTML : icon(action);
    wheel.querySelector(`[data-wheel="${action}"]`).insertAdjacentHTML('afterbegin', glyph);
  }
  // Start in cursor mode: moving/selecting a card must not accidentally draw on the board.
  setTool('select');
  new ResizeObserver(() => {
    if (pendingAgentFit && stage.clientWidth && stage.clientHeight) { pendingAgentFit = false; fit(); }
    else position();
  }).observe(stage);

  return {
    setBoard(next, visible, activeId) {
      if (workspaceId === activeId) {
        const visibleIds = new Set(visible.map(item => item.id));
        if (items.some(item => item.values?.agent_managed && !visibleIds.has(item.id))
            || items.length > 1 && visible.length === 1 && visible[0].id === rootAgentId) {
          pendingAgentFit = true;
        }
      }
      if (workspaceId !== activeId) {
        workspaceId = activeId;
        gesture = undefined;
        draftLayer.replaceChildren();
        const previous = viewports.get(activeId);
        pendingAgentFit = !previous && visible.some(item => item.id !== rootAgentId);
        const root = visible.length === 1 && visible[0].id === rootAgentId ? visible[0] : null;
        if (previous) viewport = { ...previous };
        else if (root) {
          const width = stage.clientWidth || window.innerWidth;
          const height = stage.clientHeight || window.innerHeight;
          const scale = Math.min(1, (width - 24) / root.w);
          viewport = { scale, x: width / 2 - (root.x + root.w / 2) * scale, y: height / 2 - (root.y + root.h / 2) * scale };
        } else viewport = { x: 32, y: 34, scale: 1 };
        selected.clear();
      }
      if (!canEdit()) {
        if (!['select', 'lasso', 'pan'].includes(tool)) setTool('select');
      }
      for (const button of toolButtons) button.disabled = !canEdit() && !['select', 'lasso', 'pan'].includes(button.dataset.tool);
      board = next;
      items = visible;
      lookup = new Map(visible.map(item => [item.id, item]));
      graphics = createBoardDrawing(board, lookup, { canClose });
      for (const item of selected) if (!lookup.has(item)) selected.delete(item);
      renderItems();
      if (pendingAgentFit && stage.clientWidth && stage.clientHeight) { pendingAgentFit = false; fit(); }
      else position();
    },
    frame() {
      const pixelWidth = stage.clientWidth || document.documentElement.clientWidth;
      const pixelHeight = stage.clientHeight || document.documentElement.clientHeight;
      const { x, y, scale } = viewport;
      return {
        x: -x / scale, y: -y / scale,
        width: pixelWidth / scale, height: pixelHeight / scale,
        pixelWidth, gridSpacing: Number(grid.getAttribute('width')) / scale, gridRadius: .85 / scale
      };
    },
    peers(value) { peers = value; renderPeers(); },
    select,
    setTool,
    fit,
    containerFor,
    center() { return toWorld({ x: stage.clientWidth / 2 || 440, y: stage.clientHeight / 2 || 230 }); },
    updateDock,
    deleteSelected() {
      if (!selected.size) return false;
      removeSelected();
      return true;
    },
    setHistory(undo, redo) { $('undo-edit').disabled = !undo; $('redo-edit').disabled = !redo; }
  };
}
