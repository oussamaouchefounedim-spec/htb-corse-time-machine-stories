import assert from "node:assert/strict";
import test from "node:test";
import { buildingFootprintLayer } from "../src/building-policy.ts";

test("OpenStreetMap buildings render as source footprints without fabricated heights", () => {
  for (const dark of [true, false]) {
    const layer = buildingFootprintLayer(dark);
    assert.equal(layer.type, "fill");
    assert.equal(layer["source-layer"], "building");
    assert.equal(layer.minzoom, 14);
    assert.ok(!JSON.stringify(layer).includes("render_height"));
    assert.ok(!JSON.stringify(layer).includes("fill-extrusion"));
  }
});
