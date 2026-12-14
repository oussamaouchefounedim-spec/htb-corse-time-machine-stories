import assert from "node:assert/strict";
import test from "node:test";
import { clusterScreenItems, placeScreenLabels, type LabelCandidate, type ScreenItem } from "../src/map-declutter.ts";

const item = (id: string, x: number, y: number, group = "poste", type = "poste", alerts: ScreenItem["alerts"] = []): ScreenItem =>
  ({ id, x, y, group, type, alerts });

test("clusters count each source object once and keep stable source IDs", () => {
  const input = [item("P2", 12, 4), item("P1", 0, 0), item("P3", 250, 250)];
  const grouped = clusterScreenItems(input, 20);
  assert.equal(grouped.clusters.length, 1);
  assert.equal(grouped.clusters[0].count, 2);
  assert.deepEqual(grouped.clusters[0].ids, ["P1", "P2"]);
  assert.deepEqual(grouped.singles.map((x) => x.id), ["P3"]);
  assert.equal(grouped.clusters[0].id, "cluster:P1,P2");
});

test("clusters cross pixel-grid boundaries but never mix incompatible groups", () => {
  const grouped = clusterScreenItems([
    item("A", -1, 0, "poste"), item("B", 1, 0, "poste"),
    item("C", 0, 0, "centrale", "centrale"),
  ], 5);
  assert.equal(grouped.clusters.length, 1);
  assert.deepEqual(grouped.clusters[0].ids, ["A", "B"]);
  assert.deepEqual(grouped.singles.map((x) => x.id), ["C"]);
});

test("cluster preserves type breakdown and explicit alert counts without aggregating MW", () => {
  const grouped = clusterScreenItems([
    item("P1", 0, 0, "réseau", "poste", ["critique", "alerte", "critique"]),
    item("P2", 1, 1, "réseau", "centrale", ["info"]),
  ], 10);
  assert.deepEqual(grouped.clusters[0].typeCounts, { centrale: 1, poste: 1 });
  assert.deepEqual(grouped.clusters[0].alertCounts, { critique: 1, alerte: 1, info: 1 });
});

test("cluster counts unique source constraints by level across affected equipment", () => {
  const grouped = clusterScreenItems([
    { ...item("P1", 0, 0), alerts: ["critique", "alerte"], alertIds: { critique: ["C1", "C2"], alerte: ["A1"] } },
    { ...item("P2", 1, 1), alerts: ["critique"], alertIds: { critique: ["C2", "C3"] } },
  ], 10);
  assert.deepEqual(grouped.clusters[0].alertCounts, { critique: 3, alerte: 1, info: 0 });
});

test("cluster calculations reject invalid radius, duplicate IDs and invalid projected coordinates", () => {
  assert.throws(() => clusterScreenItems([], 0), RangeError);
  assert.throws(() => clusterScreenItems([item("P", 0, 0), item("P", 1, 1)], 10), /duplicate/);
  assert.throws(() => clusterScreenItems([item("P", Number.NaN, 0)], 10), /invalid pixel coordinates/);
});

test("labels use another candidate position to avoid markers and preserve a valid previous position", () => {
  const label: LabelCandidate = { id: "P1", x: 50, y: 50, width: 40, height: 12, priority: 2, previousPosition: "right" };
  const result = placeScreenLabels([label], [{ x: 90, y: 43, width: 8, height: 14 }], {
    collisionPaddingPx: 2, gapPx: 4, maxLabels: 10, viewport: { minX: 0, minY: 0, maxX: 120, maxY: 120 },
  });
  assert.equal(result.placed.length, 1);
  assert.notEqual(result.placed[0].position, "right");
  assert.deepEqual(result.hidden, []);
});

test("label candidates avoid line segments crossing the text box", () => {
  const result = placeScreenLabels([
    { id: "P1", x: 50, y: 50, width: 40, height: 12, priority: 1 },
  ], [], {
    collisionPaddingPx: 1, gapPx: 4, maxLabels: 10,
    lineSegments: [{ x1: 50, y1: 0, x2: 50, y2: 100, paddingPx: 2 }],
  });
  assert.ok(result.placed.length === 1);
  assert.ok(["left", "right"].includes(result.placed[0].position));
});

test("a still-valid previous placement is retained to avoid visual flicker", () => {
  const result = placeScreenLabels([
    { id: "P1", x: 50, y: 50, width: 30, height: 10, priority: 1, previousPosition: "bottom" },
  ], [], { collisionPaddingPx: 0, gapPx: 4, maxLabels: 10 });
  assert.equal(result.placed[0].position, "bottom");
});

test("higher priority labels reserve space before lower priority labels", () => {
  const result = placeScreenLabels([
    { id: "low", x: 50, y: 50, width: 50, height: 20, priority: 1 },
    { id: "high", x: 50, y: 50, width: 50, height: 20, priority: 10, previousPosition: "top" },
  ], [{ x: 25, y: 54, width: 50, height: 20 }], {
    collisionPaddingPx: 2, gapPx: 4, maxLabels: 10, viewport: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
  });
  assert.equal(result.placed[0].id, "high");
  assert.equal(result.hidden[0].id, "low");
  assert.equal(result.hidden[0].reason, "collision");
});

test("protected critical labels bypass the ordinary budget and report when occluded", () => {
  const labels: LabelCandidate[] = [
    { id: "secondary", x: 40, y: 40, width: 20, height: 10, priority: 1 },
    { id: "critical", x: 40, y: 40, width: 20, height: 10, priority: 100, protected: true },
  ];
  const placed = placeScreenLabels(labels, [], { collisionPaddingPx: 0, gapPx: 2, maxLabels: 0 });
  assert.deepEqual(placed.placed.map((x) => x.id), ["critical"]);
  assert.deepEqual(placed.hidden.map((x) => [x.id, x.reason, x.protected]), [["secondary", "budget", false]]);

  const occluded = placeScreenLabels([labels[1]], [{ x: 0, y: 0, width: 100, height: 100 }], {
    collisionPaddingPx: 0, gapPx: 2, maxLabels: 0,
  });
  assert.deepEqual(occluded.hidden.map((x) => [x.id, x.reason, x.protected]), [["critical", "collision", true]]);
});

test("label budget and viewport bounds hide secondary labels without mutating input", () => {
  const labels: LabelCandidate[] = [
    { id: "P1", x: 5, y: 5, width: 20, height: 10, priority: 1 },
    { id: "P2", x: 90, y: 90, width: 20, height: 10, priority: 0 },
  ];
  const before = structuredClone(labels);
  const result = placeScreenLabels(labels, [], {
    collisionPaddingPx: 1, gapPx: 2, maxLabels: 1, viewport: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
  });
  assert.deepEqual(labels, before);
  assert.equal(result.placed.length, 1);
  assert.equal(result.hidden.length, 1);
  assert.equal(result.hidden[0].reason, "budget");

  const outside = placeScreenLabels([
    { id: "wide", x: 50, y: 50, width: 120, height: 100, priority: 0 },
  ], [], { collisionPaddingPx: 1, gapPx: 2, maxLabels: 1, viewport: { minX: 0, minY: 0, maxX: 100, maxY: 100 } });
  assert.deepEqual(outside.hidden.map((x) => [x.id, x.reason]), [["wide", "outside-viewport"]]);
});
