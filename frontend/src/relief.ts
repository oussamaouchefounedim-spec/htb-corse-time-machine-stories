/**
 * Relief: altitude of postes and lines from open elevation tiles (Terrarium PNG), and relief risks.
 *
 * The tiles are read by the browser only when the 3D view opens (about 20 tiles of 100 kB at zoom 10
 * for Corsica, fetched in parallel and cached). The thresholds come from config `relief` and are the
 * team's assumption, not EDF data: the UI says so.
 */
import type { LineState, NetworkState, ReliefConfig, Substation } from "./types";

const TILE = 256;

function tileXY(lat: number, lon: number, z: number): [number, number] {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return [((lon + 180) / 360) * n, ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n];
}

const tiles = new Map<string, Promise<ImageData | null>>();

async function loadTile(url: string): Promise<ImageData | null> {
  try {
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob());
    const canvas = new OffscreenCanvas(TILE, TILE);
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, TILE, TILE);
  } catch {
    return null;   // offline or blocked: altitudes stay unknown, no risk is invented
  }
}

/** Altitudes (m) read from the elevation tiles at a fixed zoom. */
export class Elevation {
  private loaded = new Map<string, ImageData | null>();

  constructor(private cfg: ReliefConfig) {}

  private key(x: number, y: number) {
    return `${this.cfg.dem_zoom}/${x}/${y}`;
  }

  /** Fetch every tile covering these points (in parallel, cached for the session). */
  async prepare(points: [number, number][]) {
    const need = new Set<string>();
    for (const [lat, lon] of points) {
      const [x, y] = tileXY(lat, lon, this.cfg.dem_zoom);
      need.add(this.key(Math.floor(x), Math.floor(y)));
    }
    await Promise.all([...need].map(async (k) => {
      if (this.loaded.has(k)) return;
      const [z, x, y] = k.split("/");
      const url = this.cfg.dem_url.replace("{z}", z).replace("{x}", x).replace("{y}", y);
      if (!tiles.has(url)) tiles.set(url, loadTile(url));
      this.loaded.set(k, await tiles.get(url)!);
    }));
  }

  /** Altitude in metres (null if the tile is missing). Terrarium: (R × 256 + G + B / 256) − 32768. */
  at(lat: number, lon: number): number | null {
    const [x, y] = tileXY(lat, lon, this.cfg.dem_zoom);
    const img = this.loaded.get(this.key(Math.floor(x), Math.floor(y)));
    if (!img) return null;
    const px = Math.min(TILE - 1, Math.floor((x % 1) * TILE));
    const py = Math.min(TILE - 1, Math.floor((y % 1) * TILE));
    const i = (py * TILE + px) * 4;
    return Math.max(0, Math.round(img.data[i] * 256 + img.data[i + 1] + img.data[i + 2] / 256 - 32768));
  }
}

function km(a: [number, number], b: [number, number]) {
  const dLat = (b[0] - a[0]) * 111.2;
  const dLon = (b[1] - a[1]) * 111.2 * Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

/** Points every `step` km along a polyline. */
export function samplePolyline(geom: [number, number][], step: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < geom.length; i++) {
    const a = geom[i], b = geom[i + 1];
    const n = Math.max(1, Math.ceil(km(a, b) / step));
    for (let k = 0; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  if (geom.length) out.push(geom[geom.length - 1]);
  return out;
}

export type ReliefLevel = "critique" | "alerte" | "info";

export interface ReliefRisk {
  id: string;
  kind: "givre" | "acces";
  level: ReliefLevel;
  title: string;
  message: string;
  line_id?: string;
  sub_id?: string;
  lat: number;
  lon: number;
  altitude: number;
}

export interface ReliefInfo {
  /** Altitude of each poste (m). */
  subAlt: Map<string, number>;
  /** Highest point of each line: altitude (m) and position. */
  lineTop: Map<string, { alt: number; lat: number; lon: number }>;
  risks: ReliefRisk[];
  winter: boolean;
  /** False when the elevation tiles could not be read (offline): no risk is computed. */
  available: boolean;
}

const LEVEL_ORDER: Record<ReliefLevel, number> = { critique: 0, alerte: 1, info: 2 };
const INACTIVE = new Set(["projet", "deposee"]);

type Top = { alt: number; lat: number; lon: number };
interface AltCache { subs: Record<string, number>; lines: Record<string, Top> }

/** Altitudes already computed, kept in the browser: the 3D view opens without any tile after the first time. */
function cacheKey(cfg: ReliefConfig) {
  return `htb-relief:${cfg.dem_url}:${cfg.dem_zoom}:${cfg.sample_km}`;
}
function readCache(cfg: ReliefConfig): AltCache {
  try {
    return JSON.parse(localStorage.getItem(cacheKey(cfg)) ?? "") as AltCache;
  } catch {
    return { subs: {}, lines: {} };
  }
}
const pointKey = (lat: number, lon: number) => `${lat.toFixed(5)},${lon.toFixed(5)}`;
const geomKey = (g: [number, number][]) => g.map(([a, b]) => pointKey(a, b)).join(";");

/** Altitudes and relief risks of the network state. */
export async function computeRelief(st: NetworkState, cfg: ReliefConfig, elev: Elevation): Promise<ReliefInfo> {
  const step = Math.max(0.1, cfg.sample_km);
  const cache = readCache(cfg);
  const subsTodo = st.substations.filter((s) => cache.subs[pointKey(s.lat, s.lon)] == null);
  const linesTodo = st.lines.filter((l) => !cache.lines[geomKey(l.geometry)]);
  if (subsTodo.length || linesTodo.length) {
    const samples = new Map<string, [number, number][]>(linesTodo.map((l) => [l.id, samplePolyline(l.geometry, step)]));
    await elev.prepare([...subsTodo.map((s) => [s.lat, s.lon] as [number, number]), ...[...samples.values()].flat()]);
    for (const s of subsTodo) {
      const a = elev.at(s.lat, s.lon);
      if (a != null) cache.subs[pointKey(s.lat, s.lon)] = a;
    }
    for (const l of linesTodo) {
      let best: Top | null = null;
      let complete = true;                       // a missing tile would hide the summit: do not keep it
      for (const [lat, lon] of samples.get(l.id)!) {
        const a = elev.at(lat, lon);
        if (a == null) complete = false;
        else if (!best || a > best.alt) best = { alt: a, lat, lon };
      }
      if (best && complete) cache.lines[geomKey(l.geometry)] = best;
    }
    try {
      localStorage.setItem(cacheKey(cfg), JSON.stringify(cache));
    } catch { /* storage full: recomputed next time */ }
  }

  const subAlt = new Map<string, number>();
  for (const s of st.substations) {
    const a = cache.subs[pointKey(s.lat, s.lon)];
    if (a != null) subAlt.set(s.id, a);
  }
  const lineTop = new Map<string, Top>();
  for (const l of st.lines) {
    const t = cache.lines[geomKey(l.geometry)];
    if (t) lineTop.set(l.id, t);
  }

  const month = Number(st.at.slice(5, 7));
  const winter = cfg.winter_months.includes(month);
  const available = subAlt.size > 0;
  const risks = available ? reliefRisks(st, cfg, subAlt, lineTop, winter) : [];
  return { subAlt, lineTop, risks, winter, available };
}

export function reliefRisks(
  st: NetworkState, cfg: ReliefConfig, subAlt: Map<string, number>,
  lineTop: Map<string, { alt: number; lat: number; lon: number }>, winter: boolean,
): ReliefRisk[] {
  const critical = new Map(st.analysis.critical_lines.map((c) => [c.line_id, c.impacted]));
  const risks: ReliefRisk[] = [];

  for (const l of st.lines) {
    const top = lineTop.get(l.id);
    if (!top || INACTIVE.has(l.status) || l.tech === "souterrain" || l.tech === "sous-marin" || l.tech === "hvdc") continue;
    if (top.alt < cfg.icing_altitude_m) continue;
    const isolates = critical.get(l.id);
    const level: ReliefLevel = !winter ? "info" : isolates?.length ? "critique" : "alerte";
    const msg = winter
      ? `Point haut estimé à ${top.alt} m (seuil ${cfg.icing_altitude_m} m) en période hivernale : risque de givre, neige et vent sur la ligne.`
      : `Point haut estimé à ${top.alt} m : ligne exposée au givre et à la neige pendant les mois d'hiver (hors saison à cette date).`;
    risks.push({
      id: `givre:${l.id}`, kind: "givre", level, line_id: l.id, lat: top.lat, lon: top.lon, altitude: top.alt,
      title: `Ligne d'altitude · ${l.name}`,
      message: msg + (isolates?.length ? ` Ligne critique : sa perte isolerait ${isolates.join(", ")}.` : ""),
    });
  }

  for (const s of st.substations) {
    const alt = subAlt.get(s.id);
    if (alt == null || !s.active || alt < cfg.access_altitude_m) continue;
    const exposed = s.security === "n1_fragile" || s.security === "non_alimente";
    const level: ReliefLevel = s.security === "non_alimente" ? "critique" : exposed ? "alerte" : "info";
    risks.push({
      id: `acces:${s.id}`, kind: "acces", level, sub_id: s.id, lat: s.lat, lon: s.lon, altitude: alt,
      title: `Poste d'altitude · ${s.name}`,
      message: `Poste à ${alt} m (seuil ${cfg.access_altitude_m} m) : accès plus long pour les équipes, réparation plus lente${winter ? ", surtout avec la neige" : ""}.`
        + (s.security === "non_alimente" ? " Poste actuellement non alimenté."
          : s.security === "n1_fragile" ? " Alimenté par un seul chemin : un défaut le coupe pendant toute l'intervention." : ""),
    });
  }
  return risks.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || b.altitude - a.altitude);
}

export const lineRiskOf = (info: ReliefInfo | undefined, l: LineState) => info?.risks.find((r) => r.line_id === l.id);
export const subRiskOf = (info: ReliefInfo | undefined, s: Substation) => info?.risks.find((r) => r.sub_id === s.id);
