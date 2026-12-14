import test from "node:test";
import assert from "node:assert/strict";
import { loadingLevelCode } from "../src/loading-level.ts";

test("3D charge level uses the configured warning and overload thresholds", () => {
  assert.equal(loadingLevelCode(89.9, 90, 100), 0);
  assert.equal(loadingLevelCode(90, 90, 100), 1);
  assert.equal(loadingLevelCode(99.9, 90, 100), 1);
  assert.equal(loadingLevelCode(100, 90, 100), 2);
});

test("missing and non-finite loading values do not create overload markers", () => {
  assert.equal(loadingLevelCode(null, 90, 100), 0);
  assert.equal(loadingLevelCode(Number.NaN, 90, 100), 0);
  assert.equal(loadingLevelCode(150, Number.NaN, 100), 0);
});
