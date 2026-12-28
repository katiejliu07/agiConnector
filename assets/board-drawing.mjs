import { escapeHTML as esc, isAgent, labelFor, palette, statuses } from './model.mjs';
export const inkColor = value => `var(--pen-${palette.includes(value) ? palette.indexOf(value) : palette.length - 1})`;
const statusColors = { planned: 'var(--muted)', active: 'var(--info)', done: 'var(--success)' };
const workingStates = new Set(['working', 'thinking', 'running', 'stopping']);
const agentSpeeds = new Map([['fast', 'Fast'], ['ultrafast', 'Ultrafast']]);
const agentBranches = new Set(['blue', 'pink', 'mint']);
const branchClass = item => agentBranches.has(item.values?.agent_branch) ? ' branch-' + item.values.agent_branch : '';
// Manual architecture nodes use the same renderer without becoming executable agents.
const isNode = item => isAgent(item) || item?.kind === 'card' && item.values?.diagram_node === true;
const isShape = item => !['arrow', 'ink'].includes(item.kind);
const between = (a, b) => ({ left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) });

export function drawingOrder(items) {
  return [
      ...items.filter(item => ['box', 'ellipse'].includes(item.kind)).sort((a, b) => b.w * b.h - a.w * a.h),
      ...items.filter(item => item.kind === 'arrow'),
      ...items.filter(item => !['box', 'ellipse', 'arrow'].includes(item.kind))
    ];
}

export function strokePath(points) {
  if (points.length < 2) return points.length ? `M${points[0]}h0.01` : '';
  let path = `M${points[0]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nextX, nextY] = points[i + 1];
    path += `Q${x},${y} ${(x + nextX) / 2},${(y + nextY) / 2}`;
  }
  return path + `L${points.at(-1)}`;
}

function outlinePoint(item, target) {
  const cx = item.x + item.w / 2;
  const cy = item.y + item.h / 2;
  const dx = target.x - cx;
  const dy = target.y - cy;
  const ratio = Math.max(Math.abs(dx) / (item.w / 2), Math.abs(dy) / (item.h / 2));
  return ratio > 0 ? { x: cx + dx / ratio, y: cy + dy / ratio } : { x: cx, y: cy };
}

function titleLines(value, maxChars, maxLines) {
  const pieces = String(value || '').split(/\s+/);
  const rows = [];
  let row = '';
  for (const piece of pieces) {
    if (row && row.length + piece.length + 1 > maxChars) {
      rows.push(row);
      row = '';
    }
    row += (row ? ' ' : '') + (piece.length > maxChars ? piece.slice(0, maxChars - 1) + '…' : piece);
  }
  if (row) rows.push(row);
  return rows.slice(0, maxLines).map((value, index) => index === maxLines - 1 && rows.length > maxLines ? value.slice(0, -1) + '…' : value);
}

export function createBoardDrawing(board, lookup, { canClose = () => false, showClose = true, arrowTip = 'arrow-tip' } = {}) {
  function arrowEnds(item) {
    const from = lookup.get(item.from);
    const to = lookup.get(item.to);
    const start = { x: item.x, y: item.y };
    const end = { x: item.x2, y: item.y2 };
    if (from && isShape(from)) Object.assign(start, outlinePoint(from, to ? { x: to.x + to.w / 2, y: to.y + to.h / 2 } : end));
    if (to && isShape(to)) Object.assign(end, outlinePoint(to, from ? { x: from.x + from.w / 2, y: from.y + from.h / 2 } : start));
    return [start, end];
  }

  function boundsOf(item) {
    if (item.kind === 'arrow') return between(...arrowEnds(item));
    if (item.kind === 'ink' && item.points.length) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const [x, y] of item.points) {
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
      return { left, top, right, bottom };
    }
    return { left: item.x, top: item.y, right: item.x + item.w, bottom: item.y + item.h };
  }

  function agentDrawing(item) {
    const { x, y, w, h, values = {} } = item;
    const state = workingStates.has(values.agent_status) ? 'working' : values.agent_status === 'queued' ? 'queued' : 'idle';
    const status = isAgent(item) ? { working: 'Working', queued: 'Queued', idle: 'Idle' }[state] : 'Planned';
    const model = typeof values.agent_model === 'string' ? values.agent_model.trim() : '';
    const speed = values.agent_provider === 'codex' ? agentSpeeds.get(values.agent_speed) : '';
    const telemetry = [model || (!isAgent(item) ? 'Architecture' : 'Model unassigned'), speed].filter(Boolean).join(' · ');
    const footer = h >= 52 && w >= 85;
    const title = values.diagram_title || item.title || 'Node';
    const iconX = w >= 90 ? x + 23 : x + w / 2;
    const iconY = y + (h - (footer ? 25 : 0)) / 2;
    const statusWidth = 26 + status.length * 6.5;
    const canHide = w >= 90 && canClose(item);
    const visibleTitle = titleLines(title, Math.max(5, Math.floor((w - (canHide ? 80 : 54)) / 8)), 1)[0];
    const modelSpace = w - statusWidth - 16 - (speed ? 6.5 * (speed.length + 3) : 0);
    const modelLabel = titleLines(model || (!isAgent(item) ? 'Architecture' : 'Model unassigned'), Math.max(5, Math.floor(modelSpace / 6.3)), 1)[0];
    const telemetryLine = [modelLabel, speed].filter(Boolean).join(' · ');
    return `<title>${esc(title)} · ${status} · ${esc(telemetry)}</title>
      <rect class="record-box agent-node-box${branchClass(item)}" x="${x}" y="${y}" width="${w}" height="${h}" rx="9"></rect>
      <g class="agent-node-icon" transform="translate(${iconX} ${iconY})" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
        <rect x="-3" y="-8.5" width="6" height="5.5" rx="1.2"></rect><path d="M0-3v4m-6 3V1H6v3"></path><rect x="-8.5" y="4" width="5" height="5" rx="1"></rect><rect x="3.5" y="4" width="5" height="5" rx="1"></rect>
      </g>
      ${w >= 90 ? `<text class="record-title" x="${x + 43}" y="${iconY + 5}">${esc(visibleTitle)}</text>` : ''}
      ${showClose && canHide ? `<g class="agent-dismiss" transform="translate(${x + w - 17} ${y + 17})"
        data-close-agent="${esc(item.id)}" tabindex="0" role="button" aria-label="Close ${esc(title)}">
        <rect x="-13" y="-13" width="26" height="26" rx="5"></rect>
        <path d="m-3.5 -3.5 7 7m0 -7 -7 7"></path>
      </g>` : ''}
      ${footer ? `<g class="agent-telemetry" data-state="${state}">
        <path d="M${x} ${y + h - 25}h${w}"></path>
        <circle cx="${x + 13}" cy="${y + h - 12}" r="3.2"></circle>
        <text x="${x + 22}" y="${y + h - 8}" class="agent-state">${status}</text>
        ${modelSpace >= 31.5 ? `<text x="${x + statusWidth + 6}" y="${y + h - 8}">${esc(telemetryLine)}</text>` : ''}
      </g>` : ''}`;
  }

  function drawing(item) {
    const { x, y, w, h, width } = item;
    const color = inkColor(item.color);
    if (isNode(item)) return agentDrawing(item);
    if (item.kind === 'arrow') {
      const from = lookup.get(item.from), to = lookup.get(item.to);
      if (isNode(from) && isNode(to)) {
        const direction = from.x + from.w / 2 <= to.x + to.w / 2 ? 1 : -1;
        const a = { x: direction === 1 ? from.x + from.w : from.x, y: from.y + from.h / 2 };
        const b = { x: direction === 1 ? to.x : to.x + to.w, y: to.y + to.h / 2 };
        const bend = Math.max(24, Math.abs(b.x - a.x) * .62) * direction;
        const path = `M${a.x},${a.y}C${a.x + bend},${a.y} ${b.x - bend},${b.y} ${b.x},${b.y}`;
        return `<path class="hit-line" d="${path}"></path><path class="agent-link${branchClass(item)}" d="${path}"></path>`;
      }
      const [a, b] = arrowEnds(item);
      return `<path class="hit-line" d="M${a.x},${a.y}L${b.x},${b.y}"></path><path d="M${a.x},${a.y}L${b.x},${b.y}" fill="none" stroke="${color}" stroke-width="${width}" marker-end="url(#${arrowTip})"></path>`;
    }
    if (item.kind === 'ink') {
      const path = strokePath(item.points);
      return `<path class="hit-line" d="${path}"></path><path d="${path}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"></path>`;
    }
    if (item.kind === 'box' && item.values?.agent_group === true) {
      const title = titleLines(item.title, Math.max(6, Math.floor((w - 32) / 8)), 1)[0];
      return `<rect class="agent-group${branchClass(item)}" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"></rect>
        <text class="agent-group-title${branchClass(item)}" x="${x + 16}" y="${y + 25}">${esc(title)}</text>`;
    }
    if (item.kind === 'box' || item.kind === 'ellipse') {
      const shape = item.kind === 'box' ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4"` :
        `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}"`;
      return `${shape} fill="${color}" fill-opacity=".12" stroke="${color}" stroke-width="${width}"></${item.kind === 'box' ? 'rect' : 'ellipse'}><text x="${x + w / 2}" y="${y + h / 2 + 5}" text-anchor="middle" fill="${color}" class="shape-title">${esc(titleLines(item.title, Math.max(6, Math.floor(w / 9)), 1)[0])}</text>`;
    }
    if (item.kind === 'text') {
      const rows = titleLines(item.title, Math.max(8, Math.floor(w / 10)), Math.max(1, Math.floor(h / 20)));
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent"></rect>${rows.map((row, index) => `<text x="${x + 4}" y="${y + 19 + index * 20}" fill="${color}" class="shape-title">${esc(row)}</text>`).join('')}`;
    }
    const status = statuses.find(value => value.id === item.status) || statuses[0];
    const hue = statusColors[status.id];
    const name = labelFor(board, item);
    const rows = titleLines(item.title, Math.max(6, Math.floor((w - 30) / 8)), h >= 95 ? 2 : 1);
    return `<rect class="record-box${item.kind === 'note' ? ' note' : ''}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"></rect>
      <circle cx="${x + 17}" cy="${y + 21}" r="3.3" fill="${hue}"></circle>
      <text x="${x + 28}" y="${y + 25}" class="record-kind">${esc(titleLines(name, Math.max(5, Math.floor((w - 44) / 7)), 1)[0])}</text>
      ${rows.map((row, index) => `<text x="${x + 15}" y="${y + 51 + index * 19}" class="record-title">${esc(row)}</text>`).join('')}
      ${h >= 95 ? `<text x="${x + 15}" y="${y + h - 14}" class="record-status" fill="${hue}">${esc(status.name)}</text>` : ''}`;
  }

  return { drawing, boundsOf };
}
