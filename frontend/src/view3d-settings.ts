export const LAYER_3D_KEYS = ["lines", "flow", "subs", "labels", "review", "buildings", "hill"] as const;
export const DISPLAY_INFO_KEYS = ["names", "identifiers", "coordinates", "altitude", "mw", "mva", "voltage", "capacity", "loading", "status", "alerts", "relations"] as const;
export type DisplayInfoKey = typeof DISPLAY_INFO_KEYS[number];
export type DisplayMode3D = "intelligent" | "simplifie" | "detaille" | "reseau" | "infrastructures" | "diagnostic" | "personnalise";
export type SavedView3D = { id: string; name: string; layers: Record<string, boolean>; info: Record<DisplayInfoKey, boolean> };

export const DEFAULT_DISPLAY_INFO: Record<DisplayInfoKey, boolean> = {
  names: false, identifiers: true, coordinates: false, altitude: true, mw: true, mva: true,
  voltage: true, capacity: true, loading: true, status: true, alerts: true, relations: true,
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseDisplayInfo(raw: string | null): Record<DisplayInfoKey, boolean> {
  try {
    const saved = record(JSON.parse(raw ?? "{}"));
    return Object.fromEntries(DISPLAY_INFO_KEYS.map((key) => [key, typeof saved[key] === "boolean" ? saved[key] : DEFAULT_DISPLAY_INFO[key]])) as Record<DisplayInfoKey, boolean>;
  } catch { return { ...DEFAULT_DISPLAY_INFO }; }
}

export function parseLayerState(raw: string | null): Record<string, boolean> {
  try {
    const saved = record(JSON.parse(raw ?? "{}"));
    return Object.fromEntries(LAYER_3D_KEYS.map((key) => [key, typeof saved[key] === "boolean" ? saved[key] : true]));
  } catch { return Object.fromEntries(LAYER_3D_KEYS.map((key) => [key, true])); }
}

export function parseSavedViews(raw: string | null): SavedView3D[] {
  try {
    const values: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(values)) return [];
    const ids = new Set<string>();
    const views: SavedView3D[] = [];
    for (const value of values) {
      const item = record(value);
      if (typeof item.id !== "string" || !item.id || ids.has(item.id) ||
          typeof item.name !== "string" || !item.name.trim()) continue;
      const layers = record(item.layers);
      const info = record(item.info);
      ids.add(item.id);
      views.push({
        id: item.id,
        name: item.name.trim().slice(0, 60),
        layers: Object.fromEntries(LAYER_3D_KEYS.map((key) => [key, typeof layers[key] === "boolean" ? layers[key] : true])),
        info: Object.fromEntries(DISPLAY_INFO_KEYS.map((key) => [key, typeof info[key] === "boolean" ? info[key] : DEFAULT_DISPLAY_INFO[key]])) as Record<DisplayInfoKey, boolean>,
      });
    }
    return views;
  } catch { return []; }
}
