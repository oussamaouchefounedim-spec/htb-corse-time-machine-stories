/** Pure screen-space helpers for map clustering and label placement.
 *
 * These functions only decide what is drawn. They never alter source coordinates,
 * IDs, network topology, or electrical values.
 */

export type AlertLevel = "critique" | "alerte" | "info";

export interface ScreenItem {
  id: string;
  x: number;
  y: number;
  /** Items with different groups are never put in the same visual cluster. */
  group: string;
  type: string;
  alerts?: readonly AlertLevel[];
  /** Source constraint IDs, when available, let clusters count real alerts without duplicates. */
  alertIds?: Partial<Record<AlertLevel, readonly string[]>>;
}

export interface ScreenCluster {
  id: string;
  x: number;
  y: number;
  count: number;
  ids: string[];
  group: string;
  typeCounts: Record<string, number>;
  alertCounts: Record<AlertLevel, number>;
}

export interface ScreenGrouping {
  singles: ScreenItem[];
  clusters: ScreenCluster[];
}

/** Group nearby visible markers using a spatial grid and exact pixel-distance checks.
 *
 * Connected items are clustered transitively. Category groups stay separate, and each
 * cluster retains sorted source IDs so the UI can always expose the original objects.
 */
export function clusterScreenItems(items: readonly ScreenItem[], radiusPx: number): ScreenGrouping {
  if (!Number.isFinite(radiusPx) || radiusPx <= 0) throw new RangeError("radiusPx must be positive and finite");

  const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set<string>();
  for (const item of sorted) {
    if (!item.id) throw new TypeError("screen item id must not be empty");
    if (ids.has(item.id)) throw new TypeError(`duplicate screen item id: ${item.id}`);
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) throw new TypeError(`screen item ${item.id} has invalid pixel coordinates`);
    if (!item.group || !item.type) throw new TypeError(`screen item ${item.id} needs a cluster group and type`);
    if ((item.alerts ?? []).some((level) => !["critique", "alerte", "info"].includes(level)))
      throw new TypeError(`screen item ${item.id} has an invalid alert level`);
    ids.add(item.id);
  }

  const parent = sorted.map((_, i) => i);
  const rank = sorted.map(() => 0);
  const root = (i: number): number => {
    let node = i;
    while (parent[node] !== node) {
      parent[node] = parent[parent[node]];
      node = parent[node];
    }
    return node;
  };
  const join = (a: number, b: number) => {
    let ra = root(a);
    let rb = root(b);
    if (ra === rb) return;
    if (rank[ra] < rank[rb]) [ra, rb] = [rb, ra];
    parent[rb] = ra;
    if (rank[ra] === rank[rb]) rank[ra]++;
  };

  const cellSize = radiusPx;
  const buckets = new Map<string, number[]>();
  const radiusSquared = radiusPx * radiusPx;
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const cx = Math.floor(item.x / cellSize);
    const cy = Math.floor(item.y / cellSize);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const neighbours = buckets.get(`${item.group}\u0000${cx + dx}\u0000${cy + dy}`) ?? [];
      for (const otherIndex of neighbours) {
        const other = sorted[otherIndex];
        const x = item.x - other.x;
        const y = item.y - other.y;
        if (x * x + y * y <= radiusSquared) join(i, otherIndex);
      }
    }
    const key = `${item.group}\u0000${cx}\u0000${cy}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(i);
    else buckets.set(key, [i]);
  }

  const groups = new Map<number, ScreenItem[]>();
  sorted.forEach((item, i) => {
    const r = root(i);
    const group = groups.get(r);
    if (group) group.push(item);
    else groups.set(r, [item]);
  });

  const singles: ScreenItem[] = [];
  const clusters: ScreenCluster[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      singles.push(group[0]);
      continue;
    }
    const memberIds = group.map((item) => item.id).sort((a, b) => a.localeCompare(b));
    const typeCounts: Record<string, number> = {};
    const alertCounts: Record<AlertLevel, number> = { critique: 0, alerte: 0, info: 0 };
    const alertIds: Record<AlertLevel, Set<string>> = { critique: new Set(), alerte: new Set(), info: new Set() };
    for (const item of group) {
      typeCounts[item.type] = (typeCounts[item.type] ?? 0) + 1;
      for (const level of new Set(item.alerts ?? [])) {
        const sourceIds = item.alertIds?.[level];
        if (sourceIds?.length) for (const id of sourceIds) alertIds[level].add(id);
        else alertIds[level].add(item.id);
      }
    }
    for (const level of Object.keys(alertCounts) as AlertLevel[]) alertCounts[level] = alertIds[level].size;
    clusters.push({
      id: `cluster:${memberIds.map(encodeURIComponent).join(",")}`,
      x: group.reduce((sum, item) => sum + item.x, 0) / group.length,
      y: group.reduce((sum, item) => sum + item.y, 0) / group.length,
      count: group.length,
      ids: memberIds,
      group: group[0].group,
      typeCounts,
      alertCounts,
    });
  }

  singles.sort((a, b) => a.id.localeCompare(b.id));
  clusters.sort((a, b) => a.id.localeCompare(b.id));
  return { singles, clusters };
}

export type LabelPosition = "top" | "bottom" | "left" | "right" | "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  paddingPx?: number;
}

export interface LabelCandidate {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  priority: number;
  /** P0 alerts may exceed the ordinary label budget, but are still reported if occluded. */
  protected?: boolean;
  previousPosition?: LabelPosition;
}

export interface LabelPlacement extends ScreenBox {
  id: string;
  position: LabelPosition;
}

export interface HiddenLabel {
  id: string;
  reason: "collision" | "budget" | "outside-viewport";
  protected: boolean;
}

export interface LabelLayoutOptions {
  collisionPaddingPx: number;
  gapPx: number;
  maxLabels: number;
  viewport?: { minX: number; minY: number; maxX: number; maxY: number };
  lineSegments?: readonly ScreenSegment[];
}

const LABEL_POSITIONS: readonly LabelPosition[] = [
  "top", "right", "bottom", "left", "top-right", "bottom-right", "bottom-left", "top-left",
];

function boxAt(label: LabelCandidate, position: LabelPosition, gap: number): ScreenBox {
  const { x, y, width, height } = label;
  switch (position) {
    case "top": return { x: x - width / 2, y: y - height - gap, width, height };
    case "bottom": return { x: x - width / 2, y: y + gap, width, height };
    case "left": return { x: x - width - gap, y: y - height / 2, width, height };
    case "right": return { x: x + gap, y: y - height / 2, width, height };
    case "top-left": return { x: x - width - gap, y: y - height - gap, width, height };
    case "top-right": return { x: x + gap, y: y - height - gap, width, height };
    case "bottom-left": return { x: x - width - gap, y: y + gap, width, height };
    case "bottom-right": return { x: x + gap, y: y + gap, width, height };
  }
}

function intersects(a: ScreenBox, b: ScreenBox, padding: number): boolean {
  return a.x - padding < b.x + b.width && a.x + a.width + padding > b.x &&
    a.y - padding < b.y + b.height && a.y + a.height + padding > b.y;
}

/** Liang–Barsky segment clipping against an expanded candidate label box. */
function segmentIntersectsBox(segment: ScreenSegment, box: ScreenBox, padding: number): boolean {
  const minX = box.x - padding;
  const minY = box.y - padding;
  const maxX = box.x + box.width + padding;
  const maxY = box.y + box.height + padding;
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  const p = [-dx, dx, -dy, dy];
  const q = [segment.x1 - minX, maxX - segment.x1, segment.y1 - minY, maxY - segment.y1];
  let low = 0;
  let high = 1;
  for (let i = 0; i < p.length; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
      continue;
    }
    const t = q[i] / p[i];
    if (p[i] < 0) low = Math.max(low, t);
    else high = Math.min(high, t);
    if (low > high) return false;
  }
  return true;
}

function inside(box: ScreenBox, viewport: LabelLayoutOptions["viewport"]): boolean {
  return !viewport || (box.x >= viewport.minX && box.y >= viewport.minY &&
    box.x + box.width <= viewport.maxX && box.y + box.height <= viewport.maxY);
}

/** Place high-priority labels first, keeping a previous valid position to reduce flicker.
 *
 * `obstacles` should contain viewport-projected marker, cluster, and protected line boxes.
 * The caller remains responsible for rendering an explicit critical-alert marker when a
 * protected label is returned in `hidden`.
 */
export function placeScreenLabels(
  labels: readonly LabelCandidate[],
  obstacles: readonly ScreenBox[],
  options: LabelLayoutOptions,
): { placed: LabelPlacement[]; hidden: HiddenLabel[] } {
  const { collisionPaddingPx, gapPx, maxLabels } = options;
  if (![collisionPaddingPx, gapPx, maxLabels].every(Number.isFinite) || collisionPaddingPx < 0 || gapPx < 0 || !Number.isInteger(maxLabels) || maxLabels < 0)
    throw new RangeError("label layout options must be finite and non-negative");
  if (options.viewport && (![
    options.viewport.minX, options.viewport.minY, options.viewport.maxX, options.viewport.maxY,
  ].every(Number.isFinite) || options.viewport.minX > options.viewport.maxX || options.viewport.minY > options.viewport.maxY))
    throw new RangeError("viewport bounds must be finite and ordered");
  for (const box of obstacles) {
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width < 0 || box.height < 0)
      throw new TypeError("obstacle has invalid screen geometry");
  }
  for (const segment of options.lineSegments ?? []) {
    if (![segment.x1, segment.y1, segment.x2, segment.y2, segment.paddingPx ?? 0].every(Number.isFinite) || (segment.paddingPx ?? 0) < 0)
      throw new TypeError("line segment has invalid screen geometry");
  }
  const unique = new Set<string>();
  for (const label of labels) {
    if (!label.id || unique.has(label.id)) throw new TypeError(`label id must be unique: ${label.id}`);
    unique.add(label.id);
    if (![label.x, label.y, label.width, label.height, label.priority].every(Number.isFinite) || label.width <= 0 || label.height <= 0)
      throw new TypeError(`label ${label.id} has invalid screen geometry`);
  }

  const ordered = [...labels].sort((a, b) => Number(!!b.protected) - Number(!!a.protected) || b.priority - a.priority || a.id.localeCompare(b.id));
  const placed: LabelPlacement[] = [];
  const hidden: HiddenLabel[] = [];
  let ordinaryCount = 0;
  for (const label of ordered) {
    const protectedLabel = !!label.protected;
    if (!protectedLabel && ordinaryCount >= maxLabels) {
      hidden.push({ id: label.id, reason: "budget", protected: false });
      continue;
    }

    const positions = label.previousPosition
      ? [label.previousPosition, ...LABEL_POSITIONS.filter((position) => position !== label.previousPosition)]
      : [...LABEL_POSITIONS];
    let picked: LabelPlacement | undefined;
    let bestScore = Number.POSITIVE_INFINITY;
    let outside = 0;
    for (let index = 0; index < positions.length; index++) {
      const position = positions[index];
      const box = boxAt(label, position, gapPx);
      if (!inside(box, options.viewport)) { outside++; continue; }
      if (obstacles.some((obstacle) => intersects(box, obstacle, collisionPaddingPx))) continue;
      if ((options.lineSegments ?? []).some((segment) => segmentIntersectsBox(segment, box, collisionPaddingPx + (segment.paddingPx ?? 0)))) continue;
      if (placed.some((other) => intersects(box, other, collisionPaddingPx))) continue;
      const dx = box.x + box.width / 2 - label.x;
      const dy = box.y + box.height / 2 - label.y;
      const stabilityBonus = position === label.previousPosition ? -1_000_000 : 0;
      const score = stabilityBonus + Math.hypot(dx, dy) + index * 0.01;
      if (score < bestScore) {
        bestScore = score;
        picked = { id: label.id, ...box, position };
      }
    }
    if (!picked) {
      hidden.push({ id: label.id, reason: outside === positions.length ? "outside-viewport" : "collision", protected: protectedLabel });
      continue;
    }
    placed.push(picked);
    if (!protectedLabel) ordinaryCount++;
  }
  return { placed, hidden };
}
