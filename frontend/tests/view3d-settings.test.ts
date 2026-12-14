import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DISPLAY_INFO, parseDisplayInfo, parseLayerState, parseSavedViews } from "../src/view3d-settings.ts";

test("3D layer state tolerates malformed local storage and unknown keys", () => {
  assert.equal(parseLayerState("{").buildings, true);
  const layers = parseLayerState('{"lines":false,"unknown":false}');
  assert.equal(layers.lines, false);
  assert.equal(layers.buildings, true);
  assert.equal("unknown" in layers, false);
});

test("saved 3D views are normalized and invalid records are ignored", () => {
  const views = parseSavedViews(JSON.stringify([
    { id: "v1", name: "  Réseau  ", layers: { lines: false, unknown: false }, info: { identifiers: false, wrong: true } },
    { id: "v1", name: "duplicate", layers: {}, info: {} },
    { id: "v2", name: " ", layers: {}, info: {} },
    null,
  ]));
  assert.equal(views.length, 1);
  assert.equal(views[0].name, "Réseau");
  assert.equal(views[0].layers.lines, false);
  assert.equal(views[0].layers.buildings, true);
  assert.equal(views[0].info.identifiers, false);
  assert.equal(views[0].info.altitude, DEFAULT_DISPLAY_INFO.altitude);
});

test("display information falls back field by field", () => {
  const info = parseDisplayInfo('{"names":true,"mw":"yes"}');
  assert.equal(info.names, true);
  assert.equal(info.mw, DEFAULT_DISPLAY_INFO.mw);
  assert.equal(info.identifiers, DEFAULT_DISPLAY_INFO.identifiers);
});
