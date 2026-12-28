export const statuses = [
  { id: 'planned', name: 'Planned', hue: '#8d786b' },
  { id: 'active', name: 'In progress', hue: '#276248' },
  { id: 'done', name: 'Done', hue: '#4d6591' }
];

export const palette = ['#274e3d', '#b04744', '#31578a', '#9a5d22', '#79498b', '#293332'];
export const kinds = ['card', 'note', 'box', 'ellipse', 'text', 'arrow', 'ink', 'custom'];
export const fieldKinds = ['text', 'number', 'date', 'checkbox', 'url', 'json'];
export const rootAgentId = 'root-agent';
export const agentCardSize = { width: 252, height: 72 };
export const drawingEditLimit = 1200;
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
export const id = () => crypto.randomUUID();
export const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const finite = (value, min, max, fallback) => typeof value === 'number' && Number.isFinite(value)
  ? Math.min(max, Math.max(min, value)) : fallback;
const coordinate = value => finite(value, -10000000, 10000000, 0);
const cleanDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value : '';

function cleanType(raw) {
  if (!isId(raw?.id)) return null;
  const fields = Array.isArray(raw.fields) ? raw.fields : [];
  return {
    id: raw.id, name: text(raw.name, 45).trim() || 'Custom type',
    fields: fields.slice(0, 20).filter(field => isId(field?.id)).map(field => ({
      id: field.id, name: text(field.name, 45).trim() || 'Field',
      kind: fieldKinds.includes(field.kind) ? field.kind : 'text'
    }))
  };
}

function cleanItem(raw) {
  if (!isId(raw?.id) || !kinds.includes(raw.kind)) return null;
  const values = Object.fromEntries(Object.entries(raw.values || {}).slice(0, 30).flatMap(([key, value]) =>
    isId(key) && (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || typeof value === 'string')
      ? [[key, typeof value === 'string' ? text(value, 12000) : value]] : []));
  return {
    id: raw.id, kind: raw.kind, type: isId(raw.type) ? raw.type : '',
    parent: isId(raw.parent) && raw.parent !== raw.id ? raw.parent : '',
    title: text(raw.title, 120), notes: text(raw.notes, 3000), label: text(raw.label, 36),
    due: cleanDate(raw.due), status: statuses.some(status => status.id === raw.status) ? raw.status : 'planned',
    color: palette.includes(raw.color) ? raw.color : palette[0], width: finite(raw.width, 1, 32, 3),
    x: coordinate(raw.x), y: coordinate(raw.y),
    w: finite(raw.w, 24, 1000000, 216), h: finite(raw.h, 24, 1000000, 110),
    x2: coordinate(raw.x2), y2: coordinate(raw.y2), from: isId(raw.from) ? raw.from : '', to: isId(raw.to) ? raw.to : '',
    points: Array.isArray(raw.points) ? raw.points.slice(0, 3500).filter(point => Array.isArray(point) && point.length >= 2)
      .map(point => [coordinate(point[0]), coordinate(point[1])]) : [],
    values
  };
}

function keepDrawingItems(items) {
  let remaining = drawingEditLimit;
  return items.filter(item => {
    const values = item?.values;
    const managed = (item?.kind === 'card' || item?.kind === 'arrow') && values?.agent_managed === true &&
      isId(values.agent_run) && isId(values.agent_worker);
    return managed || remaining-- > 0;
  });
}

export function cleanBoard(raw = {}) {
  return {
    name: text(raw.name, 60).trim() || 'Untitled workspace',
    description: text(raw.description, 240),
    types: (Array.isArray(raw.types) ? raw.types : []).slice(0, 50).map(cleanType).filter(Boolean),
    items: keepDrawingItems(Array.isArray(raw.items) ? raw.items : []).map(cleanItem).filter(Boolean)
  };
}

export function applyChanges(board, changes) {
  const { meta, items, types } = changes || {};
  const next = { ...board };
  if (meta && typeof meta === 'object') {
    if ('name' in meta) next.name = text(meta.name, 60).trim() || 'Untitled workspace';
    if ('description' in meta) next.description = text(meta.description, 240);
  }
  if (Array.isArray(types)) {
    const byId = new Map(board.types.map(type => [type.id, type]));
    for (const type of types.slice(0, 50)) {
      const clean = cleanType(type);
      if (clean) byId.set(clean.id, clean);
    }
    next.types = [...byId.values()].slice(0, 50);
  }
  if (Array.isArray(items)) {
    const byId = new Map(board.items.map(item => [item.id, item]));
    for (const action of items.slice(0, drawingEditLimit)) {
      if (!isId(action?.id)) continue;
      if (action.remove === true) {
        byId.delete(action.id);
      } else {
        const current = byId.get(action.id);
        const update = cleanItem({ ...current, ...action.patch, id: action.id });
        if (update && (current || action.create === true)) byId.set(action.id, update);
      }
    }
    next.items = keepDrawingItems([...byId.values()]);
  }
  return next;
}

export const isRecord = item => ['card', 'note', 'custom'].includes(item.kind);
export const isAgent = item => item?.kind === 'card' && (item.id === rootAgentId || item.values?.agent_node === true);
export function labelFor(board, item) {
  if (isAgent(item)) return 'Agent';
  if (item.kind === 'custom') return board.types.find(type => type.id === item.type)?.name || 'Custom item';
  return ({ card: 'Card', note: 'Note', box: 'Box', ellipse: 'Ellipse', text: 'Text', arrow: 'Arrow', ink: 'Ink' })[item.kind];
}
