import test from "node:test";
import assert from "node:assert/strict";
import { searchNetworkItems } from "../src/map-search.ts";

const items = [
  { kind: "sub" as const, value: { id: "P01", name: "Poste d'Ajaccio" } },
  { kind: "line" as const, value: { id: "L-P01-P02", name: "Ajaccio - Bastia" } },
  { kind: "sub" as const, value: { id: "P10", name: "Poste de Bastia" } },
];

test("map search ranks exact IDs and normalizes accents and case", () => {
  assert.equal(searchNetworkItems(items, "p10")[0].value.name, "Poste de Bastia");
  assert.equal(searchNetworkItems(items, "AJACCIO")[0].kind, "line");
  assert.equal(searchNetworkItems(items, "ajaccio - bastia")[0].kind, "line");
});

test("map search is bounded and returns no results for blank or absent queries", () => {
  assert.equal(searchNetworkItems(items, "   ").length, 0);
  assert.equal(searchNetworkItems(items, "missing").length, 0);
  assert.equal(searchNetworkItems(items, "P", 2).length, 2);
  assert.equal(searchNetworkItems(items, "P", 0).length, 0);
});
