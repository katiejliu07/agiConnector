const epsilon = 1e-8;

function intersect(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return end - start > epsilon ? [start, end] : null;
}

function clipRange(value, delta, low, high) {
  if (Math.abs(delta) < epsilon) return value >= low && value <= high ? [0, 1] : null;
  const start = (low - value) / delta;
  const end = (high - value) / delta;
  return intersect([0, 1], [Math.min(start, end), Math.max(start, end)]);
}

function clipDisk(a, dx, dy, center, radius) {
  const x = a[0] - center.x;
  const y = a[1] - center.y;
  const extent = dx * dx + dy * dy;
  const offset = x * x + y * y - radius * radius;
  if (extent < epsilon) return offset <= 0 ? [0, 1] : null;
  const projection = x * dx + y * dy;
  const root = projection * projection - extent * offset;
  if (root <= 0) return null;
  const spread = Math.sqrt(root);
  return intersect([0, 1], [(-projection - spread) / extent, (-projection + spread) / extent]);
}

function clipCapsule(a, b, from, to, radius) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const first = clipDisk(a, dx, dy, from, radius);
  if (length < epsilon) return first;
  const ux = (to.x - from.x) / length;
  const uy = (to.y - from.y) / length;
  const ax = a[0] - from.x;
  const ay = a[1] - from.y;
  const along = clipRange(ax * ux + ay * uy, dx * ux + dy * uy, 0, length);
  const across = clipRange(ay * ux - ax * uy, dy * ux - dx * uy, -radius, radius);
  const body = along && across ? intersect(along, across) : null;
  const last = clipDisk(a, dx, dy, to, radius);
  const intervals = [first, body, last].filter(Boolean);
  if (!intervals.length) return null;
  // The swept disk is convex, so its intersection with a segment is one interval.
  return [Math.min(...intervals.map(range => range[0])), Math.max(...intervals.map(range => range[1]))];
}

function insertInterval(intervals, next) {
  if (intervals.some(([start, end]) => start <= next[0] + epsilon && end >= next[1] - epsilon)) return false;
  intervals.push(next);
  intervals.sort((a, b) => a[0] - b[0]);
  for (let i = intervals.length - 1; i > 0; i--) {
    if (intervals[i - 1][1] + epsilon >= intervals[i][0]) {
      intervals[i - 1][1] = Math.max(intervals[i - 1][1], intervals[i][1]);
      intervals.splice(i, 1);
    }
  }
  return true;
}

function strokeBounds(points) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  return { left, right, top, bottom };
}

function partition(points, cuts) {
  if (points.length === 1) return { kept: [], removed: [points] };
  const kept = [];
  const removed = [];
  let previousTarget;
  function append(target, a, b) {
    if (target !== previousTarget) target.push([a]);
    target.at(-1).push(b);
    previousTarget = target;
  }
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const at = t => t <= epsilon ? a : t >= 1 - epsilon ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    let from = 0;
    for (const [start, end] of cuts.get(i) || []) {
      if (start - from > epsilon) append(kept, at(from), at(start));
      append(removed, at(start), at(end));
      from = end;
    }
    if (1 - from > epsilon) append(kept, at(from), b);
  }
  return { kept, removed };
}

export function createEraseGesture(items, radius, wholeStroke) {
  const candidates = items.filter(item => item.kind === 'ink' && item.points.length).map(item => ({
    item, bounds: strokeBounds(item.points), cuts: new Map()
  }));
  const hits = new Map();
  return {
    hits,
    extend(from, to) {
      let changed = false;
      for (const { item, bounds, cuts } of candidates) {
        if (wholeStroke && hits.has(item.id)) continue;
        const reach = radius + item.width / 2;
        const left = Math.min(from.x, to.x) - reach;
        const right = Math.max(from.x, to.x) + reach;
        const top = Math.min(from.y, to.y) - reach;
        const bottom = Math.max(from.y, to.y) + reach;
        if (bounds.right < left || bounds.left > right || bounds.bottom < top || bounds.top > bottom) continue;
        const { points } = item;
        let updated = false;
        for (let i = 0; i < Math.max(1, points.length - 1); i++) {
          const a = points[i];
          const b = points[i + 1] || a;
          if (Math.max(a[0], b[0]) < left || Math.min(a[0], b[0]) > right ||
            Math.max(a[1], b[1]) < top || Math.min(a[1], b[1]) > bottom) continue;
          const cut = clipCapsule(a, b, from, to, reach);
          if (!cut) continue;
          if (wholeStroke) {
            updated = true;
            break;
          }
          if (!cuts.has(i)) cuts.set(i, []);
          if (insertInterval(cuts.get(i), cut)) updated = true;
        }
        if (!updated) continue;
        changed = true;
        const paths = wholeStroke ? { kept: [], removed: [points] } : partition(points, cuts);
        hits.set(item.id, { item, ...paths });
      }
      return changed;
    }
  };
}
