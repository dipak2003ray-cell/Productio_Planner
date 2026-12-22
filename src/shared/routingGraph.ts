/**
 * Pure Section 22.4 routing editor helpers:
 * - Duplicate step, Move up / Move down, Auto-link in order
 * - Delete-step touching link count & confirmation message
 * - Summary lines ('Total standard minutes for 1 unit: N', 'Longest chain: N steps')
 * - Graph preview layout (column by depth, parallel stacking, link labels)
 */

export interface RoutingGraphStep {
  step_code: string;
  seq: number;
  name: string;
  machine_group_id?: string | null;
  machine_group_name?: string | null;
  run_min_per_unit: number;
  setup_min?: number;
}

export interface RoutingGraphLink {
  predecessor_step: string;
  successor_step: string;
  link_type: 'FS' | 'SS' | 'FF' | 'OVERLAP' | 'SS_FF';
  lag_min?: number | null;
  lag_basis?: 'Working' | 'Elapsed' | string | null;
  transfer_mode?: string | null;
  transfer_qty?: number | string | null;
  transfer_pct?: number | string | null;
  ff_lag_min?: number | string | null;
  release_set_qty?: number | string | null;
  qty_ratio?: number | null;
}

export interface GraphNodeLayout {
  step_code: string;
  name: string;
  group_label: string;
  depth: number;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
  is_constraint: boolean;
}

export interface GraphEdgeLayout {
  from: string;
  to: string;
  label: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  lx: number;
  ly: number;
}

export function nextStepCode(steps: { step_code: string }[]): string {
  const existing = new Set(steps.map((s) => s.step_code.trim().toUpperCase()));
  let n = Math.max(10, (steps.length + 1) * 10);
  while (existing.has(`S${n}`)) n += 10;
  return `S${n}`;
}

export function duplicateStepAt<T extends { step_code: string; seq: number }>(
  steps: T[],
  index: number,
): { steps: T[]; newStepCode: string; newIndex: number } {
  if (index < 0 || index >= steps.length) {
    return { steps, newStepCode: '', newIndex: -1 };
  }
  const source = steps[index];
  const code = nextStepCode(steps);
  const copy: T = JSON.parse(JSON.stringify(source));
  copy.step_code = code;
  const next = [...steps.slice(0, index + 1), copy, ...steps.slice(index + 1)].map((s, i) => ({
    ...s,
    seq: (i + 1) * 10,
  }));
  return { steps: next, newStepCode: code, newIndex: index + 1 };
}

export function moveStepInList<T extends { seq: number }>(
  steps: T[],
  index: number,
  direction: -1 | 1,
): { steps: T[]; newIndex: number } {
  const target = index + direction;
  if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) {
    return { steps, newIndex: index };
  }
  const copy = [...steps];
  const tmp = copy[index];
  copy[index] = copy[target];
  copy[target] = tmp;
  const reseq = copy.map((s, i) => ({ ...s, seq: (i + 1) * 10 }));
  return { steps: reseq, newIndex: target };
}

export function autoLinkStepsInOrder(steps: { step_code: string; seq: number }[]): RoutingGraphLink[] {
  const ordered = [...steps]
    .filter((s) => s.step_code.trim().length > 0)
    .sort((a, b) => a.seq - b.seq || a.step_code.localeCompare(b.step_code));
  const out: RoutingGraphLink[] = [];
  for (let i = 0; i < ordered.length - 1; i++) {
    out.push({
      predecessor_step: ordered[i].step_code.trim().toUpperCase(),
      successor_step: ordered[i + 1].step_code.trim().toUpperCase(),
      link_type: 'FS',
      lag_min: 0,
      lag_basis: 'Working',
      transfer_mode: '',
      transfer_qty: '',
      transfer_pct: '',
      ff_lag_min: '',
      release_set_qty: '',
      qty_ratio: 1,
    });
  }
  return out;
}

export function countTouchingLinks(links: { predecessor_step: string; successor_step: string }[], stepCode: string): number {
  const norm = stepCode.trim().toUpperCase();
  if (!norm) return 0;
  return links.filter(
    (l) => l.predecessor_step.trim().toUpperCase() === norm || l.successor_step.trim().toUpperCase() === norm,
  ).length;
}

export function formatDeleteStepConfirm(stepCode: string, touchingCount: number): string {
  return `Delete step ${stepCode} and its ${touchingCount} ${touchingCount === 1 ? 'link' : 'links'}?`;
}

export function formatLinkLabel(link: RoutingGraphLink): string {
  const lag = Number(link.lag_min || 0);
  if (link.link_type === 'OVERLAP') {
    if (link.transfer_mode === 'End of each shift') return lag ? `Overlap per shift +${lag}` : 'Overlap per shift';
    if (link.transfer_mode === 'After percent' && link.transfer_pct) return `Overlap ${link.transfer_pct}%${lag ? ` +${lag}` : ''}`;
    if (link.transfer_mode === 'After units' && link.transfer_qty) return `Overlap ${link.transfer_qty}u${lag ? ` +${lag}` : ''}`;
    return lag ? `Overlap +${lag}` : 'Overlap';
  }
  if (link.link_type === 'SS_FF') {
    const ff = link.ff_lag_min !== null && link.ff_lag_min !== undefined && link.ff_lag_min !== '' ? ` FF+${link.ff_lag_min}` : '';
    return `SS_FF${lag ? ` +${lag}` : ''}${ff}`;
  }
  return lag ? `${link.link_type} +${lag}` : link.link_type;
}

export function computeStepDepths(
  steps: { step_code: string }[],
  links: { predecessor_step: string; successor_step: string }[],
): Map<string, number> {
  const codes = steps.map((s) => s.step_code.trim().toUpperCase()).filter(Boolean);
  const codeSet = new Set(codes);
  const indeg = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const depth = new Map<string, number>();
  for (const c of codes) {
    indeg.set(c, 0);
    outgoing.set(c, []);
    depth.set(c, 0);
  }
  for (const l of links) {
    const a = l.predecessor_step.trim().toUpperCase();
    const b = l.successor_step.trim().toUpperCase();
    if (!codeSet.has(a) || !codeSet.has(b) || a === b) continue;
    outgoing.get(a)!.push(b);
    indeg.set(b, (indeg.get(b) ?? 0) + 1);
  }
  const queue: string[] = codes.filter((c) => (indeg.get(c) ?? 0) === 0);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const u = queue.shift()!;
    visited.add(u);
    const d = depth.get(u) ?? 0;
    for (const v of outgoing.get(u) || []) {
      if (d + 1 > (depth.get(v) ?? 0)) depth.set(v, d + 1);
      const nextDeg = (indeg.get(v) ?? 1) - 1;
      indeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }
  // Cycle-safe: unvisited nodes stay at depth 0
  return depth;
}

export function computeRoutingSummary(
  steps: { step_code: string; run_min_per_unit: number }[],
  links: { predecessor_step: string; successor_step: string }[],
): { totalStdMinPerUnit: number; longestChainSteps: number } {
  const totalRaw = steps.reduce((acc, s) => acc + (Number(s.run_min_per_unit) || 0), 0);
  const totalStdMinPerUnit = Math.round(totalRaw * 1000) / 1000;
  if (steps.length === 0) return { totalStdMinPerUnit: 0, longestChainSteps: 0 };
  const depths = computeStepDepths(steps, links);
  let maxDepth = 0;
  for (const d of depths.values()) {
    if (d > maxDepth) maxDepth = d;
  }
  return { totalStdMinPerUnit, longestChainSteps: maxDepth + 1 };
}

export function computeRoutingLayout(
  steps: RoutingGraphStep[],
  links: RoutingGraphLink[],
  constraintGroupId?: string | null,
): { nodes: GraphNodeLayout[]; edges: GraphEdgeLayout[]; width: number; height: number } {
  const nodeW = 148;
  const nodeH = 54;
  const colGap = 62;
  const rowGap = 24;
  const padX = 16;
  const padY = 18;

  const depths = computeStepDepths(steps, links);
  const byCol = new Map<number, RoutingGraphStep[]>();
  let maxCol = 0;
  for (const s of steps) {
    const code = s.step_code.trim().toUpperCase();
    if (!code) continue;
    const d = depths.get(code) ?? 0;
    if (d > maxCol) maxCol = d;
    if (!byCol.has(d)) byCol.set(d, []);
    byCol.get(d)!.push(s);
  }

  let maxRows = 1;
  const nodes: GraphNodeLayout[] = [];
  const nodeMap = new Map<string, GraphNodeLayout>();

  for (let col = 0; col <= maxCol; col++) {
    const colSteps = (byCol.get(col) || []).sort((a, b) => a.seq - b.seq);
    if (colSteps.length > maxRows) maxRows = colSteps.length;
    colSteps.forEach((s, row) => {
      const code = s.step_code.trim().toUpperCase();
      const layout: GraphNodeLayout = {
        step_code: code,
        name: s.name || '(Unnamed)',
        group_label: s.machine_group_name || 'No group',
        depth: col,
        row,
        x: padX + col * (nodeW + colGap),
        y: padY + row * (nodeH + rowGap),
        w: nodeW,
        h: nodeH,
        is_constraint: Boolean(constraintGroupId && s.machine_group_id === constraintGroupId),
      };
      nodes.push(layout);
      nodeMap.set(code, layout);
    });
  }

  const edges: GraphEdgeLayout[] = [];
  for (const l of links) {
    const fromNode = nodeMap.get(l.predecessor_step.trim().toUpperCase());
    const toNode = nodeMap.get(l.successor_step.trim().toUpperCase());
    if (!fromNode || !toNode) continue;
    const x1 = fromNode.x + fromNode.w;
    const y1 = fromNode.y + fromNode.h / 2;
    const x2 = toNode.x;
    const y2 = toNode.y + toNode.h / 2;
    const isBackward = x2 <= x1;
    let path: string;
    let lx: number;
    let ly: number;
    if (isBackward) {
      const arcY = Math.max(fromNode.y, toNode.y) + nodeH + 22;
      path = `M ${x1} ${y1} C ${x1 + 24} ${arcY}, ${x2 - 24} ${arcY}, ${x2} ${y2}`;
      lx = (x1 + x2) / 2;
      ly = arcY - 4;
    } else {
      const mx = (x1 + x2) / 2;
      path = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
      lx = mx;
      ly = (y1 + y2) / 2 - 5;
    }
    edges.push({
      from: fromNode.step_code,
      to: toNode.step_code,
      label: formatLinkLabel(l),
      x1,
      y1,
      x2,
      y2,
      path,
      lx,
      ly,
    });
  }

  const width = Math.max(280, padX * 2 + (maxCol + 1) * nodeW + maxCol * colGap);
  const height = Math.max(120, padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap + 24);
  return { nodes, edges, width, height };
}
