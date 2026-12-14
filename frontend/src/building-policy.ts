/** OpenStreetMap tile buildings are used as map footprints only.
 * OpenMapTiles `render_height` is an approximation and the hosted tiles do not carry
 * per-feature provenance that would let the UI distinguish surveyed heights from estimates.
 */
export function buildingFootprintLayer(dark: boolean) {
  return {
    id: "buildings",
    type: "fill" as const,
    source: "omt",
    "source-layer": "building",
    // At z13 the tileset may generalize or merge building areas; use detailed OSM geometry from z14.
    minzoom: 14,
    paint: {
      "fill-color": dark ? "#9aa8b8" : "#64748b",
      "fill-opacity": 0.38,
      "fill-outline-color": dark ? "#e2e8f0" : "#334155",
    },
  };
}
