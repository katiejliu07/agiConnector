import { isAgent } from './model.mjs';

// Pack branches using occupied columns. A leaf does not reserve space in a
// deeper column, but descendants in the same column keep a consistent gap.
// Anchors and unrelated drawing items stay where their owner placed them.
export function layoutAgentTree(items, { horizontalGap = 100, verticalGap = 32 } = {}) {
  const agents = new Map(items.filter(isAgent).map(item => [item.id, item]));
  const children = new Map();
  for (const item of agents.values()) {
    const parent = item.values?.agent_parent;
    if (!item.values?.agent_managed || !agents.has(parent) || parent === item.id) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(item);
  }
  const roots = [...agents.values()].filter(item => !item.values?.agent_managed && children.has(item.id));
  const positions = new Map();
  for (const root of roots) {
    const widths = [];
    function build(node, depth, ancestors = new Set()) {
      widths[depth] = Math.max(widths[depth] || 0, node.w);
      const path = new Set(ancestors).add(node.id);
      const descendants = (children.get(node.id) || []).filter(child => !path.has(child.id));
      const packed = [];
      const contour = [];
      for (const child of descendants) {
        const subtree = build(child, depth + 1, path);
        let shift = 0;
        for (let index = 0; index < subtree.contour.length; index++) {
          if (contour[index]) shift = Math.max(shift, contour[index].bottom + verticalGap - subtree.contour[index].top);
        }
        packed.push({ subtree, shift });
        subtree.contour.forEach((bounds, index) => {
          const shifted = { top: bounds.top + shift, bottom: bounds.bottom + shift };
          contour[index] = contour[index] ? { top: Math.min(contour[index].top, shifted.top), bottom: Math.max(contour[index].bottom, shifted.bottom) } : shifted;
        });
      }
      const center = contour[0] ? (contour[0].top + contour[0].bottom) / 2 : 0;
      const nodes = [{ id: node.id, depth: 0, y: 0, h: node.h }];
      for (const { subtree, shift } of packed) {
        for (const item of subtree.nodes) nodes.push({ ...item, depth: item.depth + 1, y: item.y + shift - center });
      }
      return { nodes, contour: [{ top: -node.h / 2, bottom: node.h / 2 }, ...contour.map(bounds => ({ top: bounds.top - center, bottom: bounds.bottom - center }))] };
    }
    const tree = build(root, 0);
    const columns = [root.x];
    for (let index = 1; index < widths.length; index++) columns[index] = columns[index - 1] + widths[index - 1] + horizontalGap;
    const rootCenter = root.y + root.h / 2;
    for (const node of tree.nodes) {
      if (node.id !== root.id) positions.set(node.id, { x: columns[node.depth], y: rootCenter + node.y - node.h / 2 });
    }
  }
  return positions;
}
