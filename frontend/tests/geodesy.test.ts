import test from "node:test";
import assert from "node:assert/strict";
import { geodesicDistanceMeters, pathLengthMeters, polygonAreaSquareMeters } from "../src/geodesy.ts";

test("WGS84 inverse distance matches the equatorial one-degree reference", () => {
  assert.ok(Math.abs(geodesicDistanceMeters([0, 0], [0, 1]) - 111319.490793) < 0.002);
  assert.ok(Math.abs(geodesicDistanceMeters([0, 179.5], [0, -179.5]) - 111319.490793) < 0.002);
  assert.throws(() => geodesicDistanceMeters([0, 0], [0, 180]), RangeError);
});

test("path length sums segments and supports repeated points", () => {
  const d = geodesicDistanceMeters([41.9, 8.7], [42, 8.8]);
  assert.equal(pathLengthMeters([[41.9, 8.7], [41.9, 8.7], [42, 8.8]]), d);
  assert.equal(pathLengthMeters([[0, 0]]), 0);
});

test("authalic polygon area is stable across ring orientation and rejects invalid rings", () => {
  const ring = [[0, 0], [0, 1], [1, 1], [1, 0]] as const;
  const area = polygonAreaSquareMeters(ring);
  assert.ok(Math.abs(area - 12308778361.469) < 3000);
  assert.ok(Math.abs(polygonAreaSquareMeters([...ring].reverse()) - area) < 0.001);
  assert.equal(polygonAreaSquareMeters([...ring, ring[0]]), area);
  assert.throws(() => polygonAreaSquareMeters([[0, 0], [1, 1]]), RangeError);
  assert.throws(() => polygonAreaSquareMeters([[0, 0], [1, 1], [0, 1], [1, 0]]), /Self-intersecting/);
});
