/**
 * 3D "salle de contrôle" view of the network (MapLibre GL, loaded on demand by a dynamic import so the 2D
 * app stays light).
 *
 * - Relief (Terrarium elevation tiles), satellite or street background, and flat OpenStreetMap
 *   building footprints. Building heights are not displayed because the hosted tile source does not
 *   provide per-building height provenance.
 * - Network points and line geometries use the coordinates supplied by the selected state. No station
 *   model, conductor, or pylon is synthesized where source geometry is unavailable.
 * - Panels with real figures only (no invented voltage or frequency): production / consumption banner,
 *   most loaded lines, event log, relief risks, and the Contre-expertise of the displayed study, whose
 *   findings appear as callouts on the lines and postes concerned.
 * Postes keep their anonymised codes: no place name is attached to them.
 */
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { api } from "./api";
import { buildingFootprintLayer } from "./building-policy";
import { loadingLevelCode } from "./loading-level";
import { placeScreenLabels, type LabelCandidate, type LabelPosition, type ScreenBox, type ScreenSegment } from "./map-declutter";
import {
  DEFAULT_DISPLAY_INFO, parseDisplayInfo, parseLayerState, parseSavedViews,
  type DisplayInfoKey, type DisplayMode3D,
} from "./view3d-settings";
import { Elevation, computeRelief, type ReliefInfo, type ReliefRisk } from "./relief";
import { closeReview, showReview } from "./review";
import { LEVEL_COLORS, SECURITY_COLORS, SECURITY_LABELS, STATUS_COLORS, STATUS_LABELS, esc, human } from "./format";
import type { AppConfig, LineState, NetworkState, ReliefConfig, Review, ReviewFinding, Substation } from "./types";

const LEVEL_LABELS = { critique: "Critique", alerte: "Alerte", info: "Info" } as const;
/** Hillshade strength: light on the satellite image (it already has shadows), stronger on the street map. */
const HILL_SAT = 0.25;
const HILL_MAP = 0.7;
type Basemap = "satellite" | "plan";
const IN_SERVICE = new Set(["en_service", "degrade"]);
/** Dash patterns played in a loop: the dashes seem to move along the line (direction of the transit). */
const DASHES: number[][] = [
  [0, 4, 3], [0.5, 4, 2.5], [1, 4, 2], [1.5, 4, 1.5], [2, 4, 1], [2.5, 4, 0.5], [3, 4, 0],
  [0, 0.5, 3, 3.5], [0, 1, 3, 3], [0, 1.5, 3, 2.5], [0, 2, 3, 2], [0, 2.5, 3, 1.5], [0, 3, 3, 1], [0, 3.5, 3, 0.5],
];
const KIND_COLOR = { verifie: "#ff6b6b", hypothese: "#ffb000", manquant: "#94a3b8" } as const;
type Study = { name: string; out: string[]; at: string; origin: string };

export interface Relief3DCallbacks {
  onSub?: (id: string) => void;
  onLine?: (id: string) => void;
  selectionInSidebar?: boolean;
  onClose?: () => void;
  /** Changes of the displayed study (Simulation, or retained strategy): reviewed by the Contre-expertise. */
  simulated?: () => string[];
  /** The study the Contre-expertise reviews (selected / retained strategy, or the Simulation trial); null = none. */
  study?: () => Study | null;
}

const mid = (l: LineState): [number, number] => {
  const g = l.geometry;
  const [a, b] = [g[Math.floor((g.length - 1) / 2)], g[Math.ceil((g.length - 1) / 2)]];
  return [(a[1] + b[1]) / 2, (a[0] + b[0]) / 2];
};

/** 3D « Couches »: map layers and HTML markers (labels, callouts) each checkbox shows or hides. */
const LAYERS_3D: Record<string, { label: string; ids: string[]; marker?: string }> = {
  lines: { label: "Lignes et charges", ids: ["lines", "lines-glow", "lines-hit", "risk-glow", "high-load-glow", "overload-glow"] },
  flow: { label: "Transits animés", ids: ["flow"] },
  subs: { label: "Postes et centrales", ids: ["subs", "subs-risk"] },
  labels: { label: "Noms et altitudes", ids: [], marker: "labels" },
  review: { label: "Alertes contre-expertise", ids: ["alarm-pt", "alarm-glow"], marker: "callouts" },
  buildings: { label: "Empreintes OSM (hauteur inconnue)", ids: ["buildings"] },
  hill: { label: "Relief ombré", ids: ["hill"] },
};

const DISPLAY_INFO_LABELS: Record<DisplayInfoKey, string> = {
  names: "Noms", identifiers: "Identifiants", coordinates: "Coordonnées source", altitude: "Altitude DEM estimée",
  mw: "Puissance active MW", mva: "Transformateurs et puissance MVA", voltage: "Tension kV", capacity: "Capacité MW",
  loading: "Charge %", status: "État opérationnel", alerts: "Alertes et risques", relations: "Connexions et relations",
};
function readLocalPreference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
export class Relief3D {
  private map: maplibregl.Map;
  private ready: Promise<void>;
  private elev: Elevation;
  private info?: ReliefInfo;
  private state?: NetworkState;
  private review?: Review;
  private labels: maplibregl.Marker[] = [];
  private labelTimer = 0;
  private labelPositions = new Map<string, LabelPosition>();
  private labelMeasure = document.createElement("canvas").getContext("2d");
  private callouts: maplibregl.Marker[] = [];
  private log: { time: string; level: string; text: string }[] = [];
  private reqId = 0;
  private anim = 0;
  private flowActive = false;
  private destroyed = false;
  private readonly visibilityChanged = () => {
    if (document.hidden) {
      cancelAnimationFrame(this.anim);
      this.anim = 0;
    } else this.animate();
  };
  private readonly cfg: ReliefConfig;
  private readonly declutterCfg: NonNullable<AppConfig["map"]["decluttering"]>;
  private readonly highLoadPct: number;
  private readonly overloadPct: number;
  private readonly side: HTMLElement;
  private readonly hud: HTMLElement;
  private readonly controlsRoot: HTMLElement;
  private popup = new maplibregl.Popup({ maxWidth: "340px", className: "pop3d" });
  private basemap: Basemap;

  constructor(private host: HTMLElement, app: AppConfig, private cb: Relief3DCallbacks = {}, controlsRoot?: HTMLElement) {
    this.controlsRoot = controlsRoot ?? host;
    this.cfg = app.relief!;
    this.highLoadPct = app.analysis?.high_load_pct ?? 90;
    this.overloadPct = app.analysis?.overload_pct ?? 100;
    this.declutterCfg = app.map.decluttering ?? {
      cluster_radius_px: 38, zoom_overview_max: 8.5, zoom_detail_min: 10.5,
      max_labels_per_viewport: 40, collision_padding_px: 4, label_debounce_ms: 120,
      default_display_mode: "intelligent", label_priority: { critical: 1000, attention: 400, source: 250, standard: 100 },
    };
    this.elev = new Elevation(this.cfg);
    const saved = localStorage.getItem("htb-3d-basemap");
    this.basemap = saved === "plan" || saved === "satellite" ? saved : this.cfg.default_basemap ?? "satellite";
    host.innerHTML = `<div class="v3d-map"><div class="v3d-hud"><div class="v3d-state-status" role="status" aria-live="polite">Chargement du réseau 3D…</div></div><div class="layers v3d-layers"></div><div class="legend v3d-legend collapsed"></div></div>
      <div class="v3d-side">
        <div class="v3d-head"><b>Réseau 3D</b></div>
        <div class="v3d-basemap" role="group" aria-label="Fond de carte">
          <button data-bm="satellite" title="Image satellite en couleurs réelles (forêts, maquis, neige)">🛰 Satellite</button>
          <button data-bm="plan" title="Plan OpenStreetMap (routes, noms de lieux)">🗺 Plan</button>
        </div>
        <details class="v3d-sec v3d-review"><summary>Contre-expertise</summary><div class="v3d-section-content">
          <div class="v3d-study"></div>
          <p class="small muted">Revue contradictoire : robustesse, mesures, N-1, travaux et sources externes.</p>
          <button class="primary v3d-run-review">Lancer la contre-expertise</button>
          <div class="v3d-review-out"></div>
        </div></details>
        <details class="v3d-sec v3d-load-details"><summary>Transits et surcharges</summary><div class="v3d-section-content"><div class="v3d-flows"></div></div></details>
        <details class="v3d-sec"><summary>Journal</summary><div class="v3d-section-content"><ol class="v3d-log"></ol></div></details>
        <details class="v3d-sec"><summary>Risques liés au relief</summary><div class="v3d-section-content">
          <p class="small muted">Givre au-dessus de ${this.cfg.icing_altitude_m} m en hiver, accès difficile au-dessus de ${this.cfg.access_altitude_m} m.
            <i>Hypothèse de l'équipe, pas une donnée EDF ; tracé réel des lignes inconnu : point haut estimé.</i></p>
          <div class="v3d-risks"><p class="small muted">Calcul des altitudes…</p></div></div></details>
        <details class="v3d-sec"><summary>Aide et qualité des données</summary><div class="v3d-section-content">
          <p class="small muted">Clic droit + glisser (ou Ctrl + glisser) pour incliner et tourner. Les bâtiments affichés sont des empreintes OSM sans hauteur vérifiée ; les postes restent aux coordonnées source. Les erreurs de relief n'effacent pas les lignes et les postes.</p>
        </div></details>
      </div>`;
    const uiNodes = [
      host.querySelector<HTMLElement>(".v3d-hud")!,
      host.querySelector<HTMLElement>(".v3d-layers")!,
      host.querySelector<HTMLElement>(".v3d-legend")!,
      host.querySelector<HTMLElement>(".v3d-side")!,
    ];
    if (this.controlsRoot !== host) {
      this.controlsRoot.replaceChildren(...uiNodes);
    }
    this.side = this.controlsRoot.querySelector<HTMLElement>(".v3d-side")!;
    this.hud = this.controlsRoot.querySelector<HTMLElement>(".v3d-hud")!;
    this.side.querySelector(".v3d-run-review")!.addEventListener("click", () => void this.runReview());
    this.side.querySelectorAll<HTMLButtonElement>(".v3d-basemap button").forEach((b) => {
      b.classList.toggle("active", b.dataset.bm === this.basemap);
      b.addEventListener("click", () => this.setBasemap(b.dataset.bm as Basemap));
    });

    const [[s, w], [n, e]] = app.map.bounds;
    const dark = document.documentElement.dataset.theme !== "light";
    const sat = this.basemap === "satellite";
    const empty = { type: "geojson" as const, data: { type: "FeatureCollection" as const, features: [] } };
    const style: maplibregl.StyleSpecification = {
      version: 8,
      sources: {
        osm: { type: "raster", tiles: [app.map.tiles_url], tileSize: 256, maxzoom: 15, attribution: app.map.tiles_attribution },
        sat: { type: "raster", tiles: [this.cfg.imagery_url], tileSize: 256, maxzoom: 17, attribution: this.cfg.imagery_attribution },
        // One source for terrain and hillshade (half the requests to a slow host); tileSize 512 on 256 px
        // tiles = 4 times fewer tiles for a slightly softer relief: the view opens much faster.
        dem: { type: "raster-dem", tiles: [this.cfg.dem_url], tileSize: 512, encoding: "terrarium", maxzoom: this.cfg.dem_max_zoom, attribution: this.cfg.dem_attribution },
        lines: empty, flow: empty, subs: empty, alarm: empty,
        ...(this.cfg.buildings_url ? { omt: { type: "vector" as const, url: this.cfg.buildings_url, attribution: "Bâtiments © OpenStreetMap (OpenFreeMap)" } } : {}),
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": dark ? "#0b1220" : "#dfe7ef" } },
        { id: "osm", type: "raster", source: "osm", layout: { visibility: sat ? "none" : "visible" },
          paint: dark ? { "raster-brightness-max": 0.5, "raster-saturation": -0.6, "raster-contrast": 0.1 } : { "raster-saturation": -0.3 } },
        // Satellite imagery in true colours (forests, maquis, snow), slightly toned down in dark mode.
        { id: "sat", type: "raster", source: "sat", layout: { visibility: sat ? "visible" : "none" },
          paint: dark ? { "raster-brightness-max": 0.85, "raster-contrast": 0.05 } : {} },
        { id: "hill", type: "hillshade", source: "dem",
          paint: { "hillshade-exaggeration": sat ? HILL_SAT : HILL_MAP, "hillshade-shadow-color": "#000000", "hillshade-highlight-color": dark ? "#9fb3c8" : "#ffffff" } },
        ...(this.cfg.buildings_url ? [buildingFootprintLayer(dark)] : []),
        { id: "risk-glow", type: "line", source: "lines", filter: ["has", "risk"],
          paint: { "line-color": ["get", "risk"], "line-width": 14, "line-opacity": 0.4, "line-blur": 6 } },
        { id: "high-load-glow", type: "line", source: "lines", filter: ["==", ["get", "loadLevel"], 1],
          paint: { "line-color": "#ffb000", "line-width": 11, "line-opacity": 0.58, "line-blur": 2 } },
        { id: "overload-glow", type: "line", source: "lines", filter: ["==", ["get", "loadLevel"], 2],
          paint: { "line-color": "#ff3030", "line-width": 15, "line-opacity": 0.78, "line-blur": 3 } },
        { id: "alarm-pt", type: "circle", source: "alarm", filter: ["==", ["geometry-type"], "Point"],
          paint: { "circle-radius": 22, "circle-color": ["get", "color"], "circle-opacity": 0.45, "circle-blur": 0.5 } },
        { id: "alarm-glow", type: "line", source: "alarm", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": ["get", "color"], "line-width": 18, "line-opacity": 0.55, "line-blur": 8 } },
        { id: "lines-glow", type: "line", source: "lines", filter: ["==", ["get", "live"], 1],
          paint: { "line-color": ["get", "color"], "line-width": ["*", ["get", "width"], 3], "line-opacity": 0.28, "line-blur": 5 } },
        { id: "lines", type: "line", source: "lines", layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": ["get", "color"], "line-width": ["get", "width"], "line-opacity": ["get", "opacity"] } },
        { id: "flow", type: "line", source: "flow", layout: { "line-cap": "butt" },
          paint: { "line-color": "#ffffff", "line-width": ["get", "width"], "line-opacity": 0.85, "line-dasharray": DASHES[0] } },
        { id: "lines-hit", type: "line", source: "lines", paint: { "line-width": 16, "line-opacity": 0 } },
        { id: "subs-risk", type: "circle", source: "subs", filter: ["has", "risk"],
          paint: { "circle-radius": 16, "circle-color": ["get", "risk"], "circle-opacity": 0.35, "circle-blur": 0.6 } },
        { id: "subs", type: "circle", source: "subs",
          paint: { "circle-radius": ["get", "r"], "circle-color": ["get", "color"], "circle-stroke-color": "#090b10", "circle-stroke-width": 2 } },
      ],
      terrain: { source: "dem", exaggeration: this.cfg.exaggeration },
      sky: { "sky-color": dark ? "#0b1220" : "#a9c6e8", "horizon-color": dark ? "#1e2a3d" : "#e6eef6", "fog-color": dark ? "#0b1220" : "#e6eef6", "sky-horizon-blend": 0.6 },
    };
    this.map = new maplibregl.Map({
      container: host.querySelector<HTMLElement>(".v3d-map")!,
      // Tilted view of the island from the south: centre of the bounds, closer than a flat fit.
      center: [(w + e) / 2, (s + n) / 2 - 0.08],
      zoom: 7.9,
      maxBounds: [[w - 1.5, s - 1], [e + 1.5, n + 1]],
      pitch: this.cfg.pitch,
      bearing: -15,
      maxPitch: 80,
      renderWorldCopies: false,
      fadeDuration: 0,
      attributionControl: { compact: true },
      style,
    });
    const cam = this.map.cameraForBounds([[w, s], [e, n]], { padding: 10 });
    if (cam?.zoom != null) this.map.jumpTo({ zoom: cam.zoom + 0.5 });   // tilted: the far side shrinks, come closer
    // "load" waits for every tile of the first frame; the sources exist as soon as the style is parsed.
    this.ready = new Promise<void>((resolve, reject) => {
      if (this.map.isStyleLoaded()) { resolve(); return; }
      const timer = window.setTimeout(() => reject(new Error("Le style MapLibre ne s'est pas chargé à temps.")), 15000);
      this.map.once("style.load", () => { window.clearTimeout(timer); resolve(); });
    });
    document.addEventListener("visibilitychange", this.visibilityChanged);
    void this.ready.then(() => {
      if (this.destroyed) return;
      this.animate();
      this.applyLayers();
    }).catch((error) => { if (!this.destroyed) console.warn("Initialisation des couches 3D impossible.", error); });
    this.map.on("moveend zoomend", () => this.scheduleLabelLayout());
    this.renderLayers();
    this.renderLegend();

    for (const layer of ["lines-hit", "subs"]) {
      this.map.on("mouseenter", layer, () => (this.map.getCanvas().style.cursor = "pointer"));
      this.map.on("mouseleave", layer, () => (this.map.getCanvas().style.cursor = ""));
    }
    const onSub = (e: maplibregl.MapLayerMouseEvent) => {
      const id = e.features?.[0]?.properties?.id as string | undefined;
      const sub = this.state?.substations.find((x) => x.id === id);
      if (!sub) return;
      if (this.map.getZoom() < 15) this.flyToSub(sub);   // from afar: go and see the poste in 3D
      else this.showSub(sub);
    };
    this.map.on("click", "subs", onSub);
    this.map.on("click", "lines-hit", (e) => {
      if (this.map.queryRenderedFeatures(e.point, { layers: ["subs"] }).some((f) => f.properties?.id)) return;   // poste on top wins
      const id = e.features?.[0]?.properties?.id as string | undefined;
      const l = this.state?.lines.find((x) => x.id === id);
      if (l) this.showLine(l, e.lngLat);
    });
  }

  /** Moving dashes along the lines (direction of the transit), about 20 frames per second. */
  private animate() {
    let step = 0;
    let last = 0;
    if (this.destroyed || this.anim || !this.flowActive || this.layersOn.flow === false || document.hidden) return;
    const frame = (ts: number) => {
      if (this.destroyed || !this.flowActive || this.layersOn.flow === false || document.hidden) {
        this.anim = 0;
        return;
      }
      if (ts - last > 55) {
        last = ts;
        step = (step + 1) % DASHES.length;
        if (this.map.getLayer("flow")) this.map.setPaintProperty("flow", "line-dasharray", DASHES[step]);
      }
      this.anim = requestAnimationFrame(frame);
    };
    this.anim = requestAnimationFrame(frame);
  }

  /** Draw the network of this state and recompute the relief risks (date, statuses, N-1 may have changed). */
  async update(st: NetworkState) {
    this.state = st;
    this.info = undefined;
    if (this.review && this.studyKey() !== this.reviewedOut) this.clearReview("L'étude affichée a changé : relancer la contre-expertise.");
    this.renderStudy();
    const id = ++this.reqId;
    this.setDataStatus("Préparation des couches réseau…", "loading");
    // Start the altitudes before MapLibre floods the connections with its terrain tiles (same host).
    const relief = computeRelief(st, this.cfg, this.elev).catch((error) => {
      console.warn("Altitude 3D indisponible; le réseau reste affiché sans risques de relief.", error);
      return { subAlt: new Map(), lineTop: new Map(), risks: [], winter: false, available: false };
    });
    try {
      await this.ready;
      if (id !== this.reqId) return;
      const counts = this.draw(st);               // network first: visible before optional relief tiles
      this.renderHud(st, counts);
      this.renderFlows(st);
      this.logState(st);
      const info = await relief;
      if (id !== this.reqId) return;
      this.info = info;
      this.draw(st);
      this.renderRisks();
    } catch (error) {
      if (id !== this.reqId) return;
      console.error("Échec du rendu 3D du réseau.", error);
      this.setDataStatus("Échec du rendu réseau 3D. Revenez en carte 2D et réessayez.", "error");
      this.pushLog("critique", "Le réseau n'a pas pu être dessiné : " + String(error));
    }
  }

  private setDataStatus(message: string, level: "loading" | "ready" | "warning" | "error") {
    const status = this.hud.querySelector<HTMLElement>(".v3d-state-status");
    if (!status) return;
    status.dataset.level = level;
    status.textContent = message;
  }

  private draw(st: NetworkState) {
    const risk = new Map<string, ReliefRisk>();
    for (const r of this.info?.risks ?? []) risk.set(r.line_id ?? r.sub_id!, r);
    const hot = (k: string) => {
      const r = risk.get(k);
      return r && r.level !== "info" ? { risk: LEVEL_COLORS[r.level] } : {};
    };
    const width = (l: LineState) => {
      if (!IN_SERVICE.has(l.status)) return l.status === "defaut" || l.status === "consignee" ? 4 : 2;
      return Math.min(9, 2.5 + Math.abs(l.flow_mw ?? 0) / 14);
    };
    const validLines = st.lines.filter((line) => Array.isArray(line.geometry) && line.geometry.length >= 2 &&
      line.geometry.every((point) => Array.isArray(point) && point.length === 2 &&
        Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
        Math.abs(point[0]) <= 90 && Math.abs(point[1]) <= 180));
    const validSubstations = st.substations.filter((sub) =>
      Number.isFinite(sub.lat) && Number.isFinite(sub.lon) && Math.abs(sub.lat) <= 90 && Math.abs(sub.lon) <= 180);
    (this.map.getSource("lines") as maplibregl.GeoJSONSource).setData({
      type: "FeatureCollection",
      features: validLines.map((l) => ({
        type: "Feature",
        properties: {
          id: l.id, color: STATUS_COLORS[l.status], width: width(l), live: IN_SERVICE.has(l.status) ? 1 : 0,
          loadLevel: IN_SERVICE.has(l.status) ? loadingLevelCode(l.loading_pct, this.highLoadPct, this.overloadPct) : 0,
          opacity: l.status === "deposee" ? 0.35 : l.status === "projet" ? 0.7 : 1,
          ...hot(l.id),
        },
        geometry: { type: "LineString", coordinates: l.geometry.map(([lat, lon]) => [lon, lat]) },
      })),
    });
    // flow direction: geometry oriented from where the power comes to where it goes
    (this.map.getSource("flow") as maplibregl.GeoJSONSource).setData({
      type: "FeatureCollection",
      features: validLines.filter((l) => IN_SERVICE.has(l.status) && Math.abs(l.flow_mw ?? 0) >= 1).map((l) => {
        const pts = l.geometry.map(([lat, lon]) => [lon, lat]);
        return { type: "Feature", properties: { width: Math.max(1.2, width(l) * 0.45) },
          geometry: { type: "LineString", coordinates: (l.flow_mw ?? 0) < 0 ? pts.reverse() : pts } };
      }),
    });
    (this.map.getSource("subs") as maplibregl.GeoJSONSource).setData({
      type: "FeatureCollection",
      features: validSubstations.map((s) => ({
        type: "Feature",
        properties: { id: s.id, r: s.kind === "poste" ? 5 : 7, color: this.subColor(s), ...hot(s.id) },
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      })),
    });
    this.drawLabels({ ...st, lines: validLines, substations: validSubstations });
    return {
      lines: validLines.length,
      substations: validSubstations.length,
      invalidLines: st.lines.length - validLines.length,
      invalidSubstations: st.substations.length - validSubstations.length,
    };
  }

  private subColor(s: Substation) {
    if (!s.active) return "#a78bfa";
    if (s.kind !== "poste") return s.is_source ? "#00b5e2" : "#475569";
    return SECURITY_COLORS[s.security ?? "securise"];
  }

  /** Reposition labels after the camera settles; the debounce avoids rebuilding HTML markers while dragging. */
  private scheduleLabelLayout() {
    window.clearTimeout(this.labelTimer);
    this.labelTimer = window.setTimeout(() => {
      this.labelTimer = 0;
      if (!this.destroyed && this.state) this.drawLabels(this.state);
    }, Math.max(0, this.declutterCfg.label_debounce_ms));
  }

  /** HTML labels are collision-placed in screen space; the underlying network coordinates stay untouched. */
  private drawLabels(st: NetworkState) {
    for (const marker of this.labels) marker.remove();
    this.labels = [];
    if (this.layersOn.labels === false) return;

    const container = this.map.getContainer();
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    const zoom = this.map.getZoom();
    const critical = new Set(st.constraints.filter((c) => c.level === "critique").flatMap((c) => c.substation_ids));
    const ctx = this.labelMeasure;
    if (ctx) ctx.font = "600 11px system-ui, sans-serif";
    const candidates: LabelCandidate[] = [];
    const sourceById = new Map<string, Substation>();
    const obstacles: ScreenBox[] = [];

    for (const sub of st.substations) {
      const point = this.map.project([sub.lon, sub.lat]);
      if (point.x < -40 || point.y < -40 || point.x > width + 40 || point.y > height + 40) continue;
      obstacles.push({ x: point.x - 18, y: point.y - 18, width: 36, height: 36 });
      if (!sub.active) continue;
      const protectedLabel = critical.has(sub.id);
      const priority = protectedLabel ? this.declutterCfg.label_priority.critical
        : sub.security === "non_alimente" || sub.security === "n1_fragile" ? this.declutterCfg.label_priority.attention
          : sub.is_source || sub.kind !== "poste" ? this.declutterCfg.label_priority.source : this.declutterCfg.label_priority.standard;
      const allowedByZoom = zoom <= this.declutterCfg.zoom_overview_max ? protectedLabel
        : zoom < this.declutterCfg.zoom_detail_min ? protectedLabel || priority >= this.declutterCfg.label_priority.source : true;
      if (!allowedByZoom) continue;

      const altitude = this.info?.subAlt.get(sub.id);
      const text = this.labelText(sub, altitude);
      if (!text) continue;
      const labelWidth = Math.ceil(Math.max(34, (ctx?.measureText(text).width ?? text.length * 6.5) + 12));
      candidates.push({
        id: sub.id, x: point.x, y: point.y, width: labelWidth, height: 18,
        priority, protected: protectedLabel, previousPosition: this.labelPositions.get(sub.id),
      });
      sourceById.set(sub.id, sub);
    }

    const lineSegments: ScreenSegment[] = [];
    const margin = 48;
    for (const line of st.lines) for (let i = 0; i + 1 < line.geometry.length; i++) {
      const [aLat, aLon] = line.geometry[i];
      const [bLat, bLon] = line.geometry[i + 1];
      const a = this.map.project([aLon, aLat]);
      const b = this.map.project([bLon, bLat]);
      if (Math.max(a.x, b.x) < -margin || Math.min(a.x, b.x) > width + margin ||
          Math.max(a.y, b.y) < -margin || Math.min(a.y, b.y) > height + margin) continue;
      lineSegments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, paddingPx: 2 });
    }
    const mapRect = container.getBoundingClientRect();
    for (const marker of this.callouts) {
      const rect = marker.getElement().getBoundingClientRect();
      obstacles.push({ x: rect.left - mapRect.left, y: rect.top - mapRect.top, width: rect.width, height: rect.height });
    }

    const layout = placeScreenLabels(candidates, obstacles, {
      collisionPaddingPx: this.declutterCfg.collision_padding_px,
      gapPx: 5,
      maxLabels: this.declutterCfg.max_labels_per_viewport,
      viewport: { minX: 0, minY: 0, maxX: width, maxY: height },
      lineSegments,
    });
    const activeIds = new Set(candidates.map((candidate) => candidate.id));
    for (const id of this.labelPositions.keys()) if (!activeIds.has(id)) this.labelPositions.delete(id);
    this.labelPositions = new Map(layout.placed.map((placement) => [placement.id, placement.position]));

    this.labels = layout.placed.flatMap((placement) => {
      const sub = sourceById.get(placement.id);
      if (!sub) return [];
      const element = document.createElement("div");
      element.dataset.id = sub.id;
      const altitude = this.info?.subAlt.get(sub.id);
      const label = this.labelText(sub, altitude);
      if (sub.kind !== "poste") {
        element.className = "v3d-label gen";
        element.title = sub.kind === "interconnexion" ? "Interconnexion ; puissance non renseignée par les données chargées" : "Informations issues de l'état chargé ; altitude DEM approximative";
        element.textContent = label;
      } else {
        element.className = `v3d-label${critical.has(sub.id) ? " is-critical" : ""}`;
        element.title = altitude == null ? `${sub.id} ; altitude indisponible` : `${sub.id} ; altitude approximative issue du DEM, résolution limitée`;
        element.textContent = label;
      }
      element.tabIndex = 0;
      element.setAttribute("role", "button");
      element.setAttribute("aria-label", `Ouvrir la fiche de ${sub.name}`);
      const openDetails = (event: Event) => {
        event.stopPropagation();
        this.showSub(sub);
      };
      element.addEventListener("click", openDetails);
      element.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openDetails(event);
        }
      });
      const at = this.map.unproject([placement.x, placement.y]);
      return [new maplibregl.Marker({ element, anchor: "top-left", offset: [0, 0] }).setLngLat(at).addTo(this.map)];
    });
  }

  private labelText(sub: Substation, altitude?: number) {
    const parts: string[] = [];
    if (this.displayInfo.names) parts.push(sub.name);
    if (this.displayInfo.identifiers) parts.push(sub.id);
    if (this.displayInfo.altitude && altitude != null) parts.push(`~${Math.round(altitude)} m DEM`);
    if (this.displayInfo.mw && sub.kind !== "interconnexion" && Number.isFinite(sub.gen_mw) && sub.gen_mw > 0)
      parts.push(`${Math.round(sub.gen_mw)} MW`);
    return parts.join(" · ");
  }

  private identityHtml(name: string, id: string) {
    const parts = [this.displayInfo.names ? esc(name) : "", this.displayInfo.identifiers ? esc(id) : ""].filter(Boolean);
    return parts.length ? parts.join(" · ") : "Détails de l'équipement";
  }

  // ---------- panels ----------
  private renderHud(st: NetworkState, counts: { lines: number; substations: number; invalidLines: number; invalidSubstations: number }) {
    const k = st.analysis.kpis;
    const gen = st.substations.reduce((a, s) => a + (s.gen_mw || 0), 0);
    const tile = (label: string, value: string, cls = "") => `<div class="hud-tile ${cls}"><span>${label}</span><b>${value}</b></div>`;
    const loaded = st.lines.filter((line) => IN_SERVICE.has(line.status) && line.loading_pct != null && Number.isFinite(line.loading_pct));
    const mostLoaded = loaded.reduce<LineState | undefined>((best, line) =>
      !best || (line.loading_pct ?? -1) > (best.loading_pct ?? -1) ? line : best, undefined);
    const maxPct = mostLoaded?.loading_pct;
    const level = loaded.length ? loadingLevelCode(maxPct, this.highLoadPct, this.overloadPct) : k.overloads > 0 ? 2 : 1;
    const overloadText = k.overloads > 0 ? "⚠ " + k.overloads + " surcharge(s) calculée(s)"
      : loaded.length ? "✓ Aucune surcharge calculée" : "Charge insuffisante pour conclure";
    const loadText = mostLoaded && maxPct != null
      ? "Max. " + maxPct.toFixed(1) + " % · " + esc(mostLoaded.name)
      : "Charge indisponible pour cet état";
    const hiddenLayers = [this.layersOn.lines === false ? "lignes" : "", this.layersOn.subs === false ? "postes" : ""].filter(Boolean);
    const stateMessage = counts.lines || counts.substations
      ? counts.substations + " postes · " + counts.lines + " lignes chargés" +
        (hiddenLayers.length ? " · couche(s) masquée(s) : " + hiddenLayers.join(", ") : "") +
        (counts.invalidLines || counts.invalidSubstations ? " · " + (counts.invalidLines + counts.invalidSubstations) + " géométries invalides ignorées" : "")
      : "Aucune donnée réseau exploitable reçue";
    this.hud.innerHTML = `<div class="v3d-state-status" data-level="${counts.lines || counts.substations ? counts.invalidLines || counts.invalidSubstations ? "warning" : "ready" : "error"}" role="status" aria-live="polite">${stateMessage}</div>
      <div class="v3d-overload-summary level-${level}" aria-label="${esc(overloadText + ". " + loadText)}">
        <b>${overloadText}</b><span>${loadText}</span>
      </div>
      <details class="v3d-kpi-details"><summary>Indicateurs</summary><div class="v3d-kpi-grid">
        ${tile("Production", `${Math.round(gen)} MW`)}
        ${tile("Consommation", `${Math.round(k.load_mw)} MW`)}
        ${tile("Non desservi", `${k.shed_mw.toFixed(1)} MW`, k.shed_mw >= 0.5 ? "bad" : "ok")}
        ${tile("Postes coupés", String(k.postes_non_alimentes), k.postes_non_alimentes ? "bad" : "ok")}
        ${tile("Surcharges", String(k.overloads), k.overloads ? "bad" : "ok")}
        ${tile("Robustesse N-1", `${k.robustesse} %`, k.robustesse < 80 ? "warn" : "ok")}
        ${tile(st.is_forecast ? "Prévisionnel" : "Historique", human(st.at))}
      </div></details>`;
  }

  private renderFlows(st: NetworkState) {
    const rows = st.lines.filter((l) => l.loading_pct != null && Number.isFinite(l.loading_pct) && IN_SERVICE.has(l.status))
      .sort((a, b) => (b.loading_pct ?? 0) - (a.loading_pct ?? 0)).slice(0, 8);
    const box = this.side.querySelector<HTMLElement>(".v3d-flows")!;
    const maximum = rows[0];
    const overloadCount = st.analysis.kpis.overloads;
    const summary = overloadCount
      ? "<p class='small warn'>⚠ " + overloadCount + " surcharge(s) critique(s) calculée(s) ; lignes rouges sur la carte.</p>"
      : maximum
        ? "<p class='small ok'>Aucune surcharge calculée. Maximum : " + maximum.loading_pct + " % — seuil d'alerte " + this.highLoadPct + " % (" + esc(maximum.name) + ").</p>"
        : "<p class='small muted'>Aucune charge calculable à cette date.</p>";
    box.innerHTML = summary + (rows.length ? rows.map((l) => {
      const pct = l.loading_pct ?? 0;
      const code = loadingLevelCode(pct, this.highLoadPct, this.overloadPct);
      const c = code === 2 ? "#ff3030" : code === 1 ? "#ffb000" : "#88D910";
      return `<div class="flow-row" data-id="${esc(l.id)}" title="Cliquer pour s'y rendre">
        <span class="flow-name">${esc(l.name)}</span><span class="flow-mw">${Math.abs(l.flow_mw ?? 0).toFixed(0)} MW</span>
        <span class="flow-bar"><i style="width:${Math.min(100, pct)}%;background:${c}"></i></span><span class="flow-pct" style="color:${c}">${pct} %</span></div>`;
    }).join("") : "");
    box.querySelectorAll<HTMLElement>(".flow-row").forEach((r) => r.addEventListener("click", () => {
      const l = st.lines.find((x) => x.id === r.dataset.id);
      if (l) this.focusLine(l);
    }));
  }

  private stamp() {
    return new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  private pushLog(level: string, text: string) {
    this.log.unshift({ time: this.stamp(), level, text });
    this.log = this.log.slice(0, 40);
    this.side.querySelector<HTMLElement>(".v3d-log")!.innerHTML = this.log.map((e) =>
      `<li class="lv-${e.level}"><time>${e.time}</time> ${esc(e.text)}</li>`).join("");
  }

  private logState(st: NetworkState) {
    this.pushLog("info", `État du réseau chargé : ${human(st.at)} (${st.is_forecast ? "prévisionnel" : "historique"})`);
    for (const c of st.constraints.filter((x) => x.level === "critique").slice(0, 5)) this.pushLog("critique", `${c.title} · ${c.message}`);
  }

  // ---------- Contre-expertise on the map ----------
  private reviewedOut = "";

  private currentStudy(): Study | null {
    if (!this.state) return null;
    return this.cb.study?.() ?? null;
  }

  private studyKey() {
    const s = this.currentStudy();
    return s ? JSON.stringify([s.at, [...s.out].sort()]) : JSON.stringify([this.state?.at, []]);
  }

  /** What will be reviewed: said before the button, so the engineer knows which study is challenged. */
  private renderStudy() {
    const box = this.side.querySelector<HTMLElement>(".v3d-study")!;
    const s = this.currentStudy();
    if (!s) {
      box.innerHTML = `<p class="small warn">Aucune stratégie sélectionnée : la revue portera sur le réseau de la date, sans manœuvre.
        Sélectionnez une stratégie dans le tableau (Simulation) pour la faire examiner.</p>`;
      return;
    }
    const other = this.state && s.at !== this.state.at;
    box.innerHTML = `<div class="v3d-study-card"><b>${esc(s.name)}</b><span class="muted small">${esc(s.origin)}</span>
      <span class="small">${esc(human(s.at))} · ${s.out.length ? `${s.out.length} manœuvre(s)` : "aucune manœuvre"}</span>
      ${other ? `<span class="small warn">La carte montre le ${esc(human(this.state!.at))} ; l'étude porte sur sa propre date.</span>` : ""}</div>`;
  }

  private async runReview() {
    const st = this.state;
    if (!st) return;
    const study = this.currentStudy() ?? { name: "Réseau de la date (aucune stratégie)", out: [], at: st.at, origin: "aucune stratégie sélectionnée" };
    const btn = this.side.querySelector<HTMLButtonElement>(".v3d-run-review")!;
    btn.disabled = true;
    btn.textContent = "Contre-expertise en cours…";
    this.pushLog("info", `Contre-expertise de « ${study.name} » (${study.out.length} manœuvre(s), ${human(study.at)})`);
    try {
      this.review = await api.review(study.at, study.name, study.out);
      this.reviewedOut = this.studyKey();
      this.reviewOrigin = study.origin;
      const r = this.review;
      for (const t of r.tests)
        this.pushLog(t.holds ? "ok" : "alerte", `Test ${t.label} : ${t.holds ? "la conclusion tient" : `la conclusion change (${t.changes[0] ?? ""})`}`);
      for (const f of r.findings.filter((x) => x.kind === "verifie")) this.pushLog("critique", `Problème vérifié · ${f.title}`);
      for (const u of r.summary.sources_unavailable) this.pushLog("alerte", `Source indisponible · ${u}`);
      this.renderReview();
      this.drawCallouts();
      this.openInvestigation();
    } catch (e) {
      this.pushLog("critique", `Contre-expertise impossible : ${String(e)}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "Relancer la contre-expertise";
    }
  }

  private reviewOrigin = "";

  private openInvestigation() {
    if (!this.review) return;
    showReview(this.review, { origin: this.reviewOrigin, locate: (f) => this.focusFinding(f), onClose: () => this.focusFinding(null) });
  }

  private renderReview() {
    const r = this.review!;
    const box = this.side.querySelector<HTMLElement>(".v3d-review-out")!;
    const lbl = { verifie: ["problème vérifié", "problèmes vérifiés"], hypothese: ["hypothèse à revoir", "hypothèses à revoir"],
      manquant: ["preuve manquante", "preuves manquantes"] } as const;
    const ok = r.sources.filter((x) => !x.internal && (x.status === "ok" || x.status === "cache")).length;
    const ext = r.sources.filter((x) => !x.internal).length;
    box.innerHTML = `
      <div class="v3d-counts">${(Object.keys(lbl) as (keyof typeof lbl)[]).map((k) =>
        `<span style="--k:${KIND_COLOR[k]}">${r.counts[k]} ${lbl[k][r.counts[k] > 1 ? 1 : 0]}</span>`).join("")}</div>
      <div class="v3d-tests">${r.tests.map((t) => `<span class="${t.holds ? "holds" : "breaks"}" title="${esc(t.changes.join(" ; "))}">${t.holds ? "✓" : "⚠"} ${esc(t.label)}</span>`).join("")}</div>
      <p class="small">Sources externes consultées : <b>${ok} / ${ext}</b>${r.summary.sources_unavailable.length ? ` <span class="warn">(${r.summary.sources_unavailable.length} indisponible(s))</span>` : ""}</p>
      <button class="v3d-open-report">🔎 Ouvrir l'investigation</button>`;
    box.querySelector(".v3d-open-report")!.addEventListener("click", () => this.openInvestigation());
  }

  /** Highlight one finding (its postes / lines only) and fly to it; null = back to all the findings. */
  private focusFinding(f: ReviewFinding | null) {
    if (!this.review || !this.state) return;
    if (!f) {
      this.drawCallouts(undefined, false);
      return;
    }
    this.drawCallouts(f, false);
    const pts: [number, number][] = [];
    for (const id of f.line_ids) this.state.lines.find((l) => l.id === id)?.geometry.forEach(([lat, lon]) => pts.push([lon, lat]));
    for (const id of f.substation_ids) {
      const s = this.state.substations.find((x) => x.id === id);
      if (s) pts.push([s.lon, s.lat]);
    }
    if (!pts.length) return;
    const lons = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    const canvas = this.map.getCanvas().getBoundingClientRect();
    const dockEl = document.querySelector(".rv-dock")?.getBoundingClientRect();
    const right = dockEl ? Math.max(60, canvas.right - dockEl.left + 60) : 60;
    const pad = { top: 120, bottom: 60, left: 60, right: Math.min(right, canvas.width - 200) };
    this.map.fitBounds([[Math.min(...lons) - 0.02, Math.min(...lats) - 0.02], [Math.max(...lons) + 0.02, Math.max(...lats) + 0.02]],
      { padding: pad, pitch: 50, maxZoom: 12, duration: 1200 });
  }

  /** One callout per line / poste concerned by a finding, at the middle of the line or above the poste. */
  private drawCallouts(only?: ReviewFinding, log = true) {
    for (const m of this.callouts) m.remove();
    this.callouts = [];
    const st = this.state!;
    const r = this.review;
    if (!r) return;
    const findings = only ? [only] : r.findings;
    const lines = new Map(st.lines.map((l) => [l.id, l]));
    const subs = new Map(st.substations.map((s) => [s.id, s]));
    const tags = new Map<string, { kind: keyof typeof KIND_COLOR; tags: string[]; at: [number, number]; name: string }>();
    const order = { verifie: 0, hypothese: 1, manquant: 2 };
    const add = (key: string, kind: keyof typeof KIND_COLOR, tag: string, at: [number, number], name: string) => {
      const t = tags.get(key) ?? { kind, tags: [], at, name };
      if (order[kind] < order[t.kind]) t.kind = kind;
      if (!t.tags.includes(tag)) t.tags.push(tag);
      tags.set(key, t);
    };
    for (const f of findings) {
      for (const id of f.line_ids) {
        const l = lines.get(id);
        if (l) add(`L:${id}`, f.kind, f.tag, mid(l), l.name);
      }
      for (const id of f.substation_ids) {
        const s = subs.get(id);
        if (s) add(`S:${id}`, f.kind, f.tag, [s.lon, s.lat], s.name);
      }
    }
    (this.map.getSource("alarm") as maplibregl.GeoJSONSource).setData({
      type: "FeatureCollection",
      features: [...tags.entries()].map(([k, t]) => ({
        type: "Feature" as const, properties: { color: KIND_COLOR[t.kind] },
        geometry: k.startsWith("L:")
          ? { type: "LineString" as const, coordinates: lines.get(k.slice(2))!.geometry.map(([lat, lon]) => [lon, lat]) }
          : { type: "Point" as const, coordinates: t.at },
      })),
    });
    // Staggered heights (north to south) so that close callouts do not cover each other.
    const list = [...tags.values()].sort((a, b) => b.at[1] - a.at[1]);
    list.forEach((t, i) => {
      const lead = 24 + (i % 3) * 46;
      const el = document.createElement("div");
      el.className = "v3d-callout";
      el.style.setProperty("--k", KIND_COLOR[t.kind]);
      el.style.setProperty("--lead", `${lead}px`);
      const more = t.tags.length > 1 ? ` <i>+${t.tags.length - 1}</i>` : "";
      el.title = t.tags.join("\n");
      el.innerHTML = `<b>⚠ ${esc(t.tags[0])}${more}</b><small>${esc(t.name)}</small>`;
      this.callouts.push(new maplibregl.Marker({ element: el, anchor: "bottom", offset: [0, -lead] }).setLngLat(t.at).addTo(this.map));
    });
    if (log) this.pushLog(tags.size ? "alerte" : "ok", tags.size ? `${tags.size} ouvrage(s) mis en cause, signalés sur la carte` : "Aucun ouvrage mis en cause directement");
    this.scheduleLabelLayout();
  }

  private clearReview(msg: string) {
    this.review = undefined;
    for (const m of this.callouts) m.remove();
    this.callouts = [];
    (this.map.getSource("alarm") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: [] });
    this.side.querySelector<HTMLElement>(".v3d-review-out")!.innerHTML = `<p class="small muted">${esc(msg)}</p>`;
    this.side.querySelector<HTMLButtonElement>(".v3d-run-review")!.textContent = "Lancer la contre-expertise";
    this.scheduleLabelLayout();
  }

  // ---------- relief risks ----------
  private renderRisks() {
    const box = this.side.querySelector<HTMLElement>(".v3d-risks")!;
    const info = this.info!;
    if (!info.available) {
      box.innerHTML = `<p class="small warn">Altitudes indisponibles (tuiles de relief inaccessibles, hors ligne ?). Aucun risque calculé.</p>`;
      return;
    }
    const counts = { critique: 0, alerte: 0, info: 0 };
    for (const r of info.risks) counts[r.level]++;
    const top = [...info.subAlt.entries()].sort((a, b) => b[1] - a[1])[0];
    box.innerHTML = `
      <div class="v3d-kpis">
        <span style="--c:${LEVEL_COLORS.critique}">${counts.critique} critique${counts.critique > 1 ? "s" : ""}</span>
        <span style="--c:${LEVEL_COLORS.alerte}">${counts.alerte} alerte${counts.alerte > 1 ? "s" : ""}</span>
        <span style="--c:${LEVEL_COLORS.info}">${counts.info} info</span>
      </div>
      <p class="small muted">${info.winter ? "❄ Période hivernale à cette date : le givre compte." : "☀ Hors période hivernale : lignes d'altitude en simple info."}
        ${top ? `Poste le plus haut selon le DEM : <b>${esc(top[0])}</b> (~${top[1]} m).` : ""}</p>
      ${info.risks.length ? `<ul class="v3d-list">${info.risks.map((r) => `
        <li data-id="${esc(r.id)}" title="Cliquer pour s'y rendre">
          <span class="lvl" style="background:${LEVEL_COLORS[r.level]}">${LEVEL_LABELS[r.level]}</span>
          <b>${r.kind === "givre" ? "❄" : "⛰"} ${esc(r.title)}</b><br><span class="muted small">${esc(r.message)}</span>
        </li>`).join("")}</ul>` : `<p class="ok small">✓ Aucun risque lié au relief avec ces seuils.</p>`}`;
    box.querySelectorAll<HTMLElement>("li[data-id]").forEach((li) =>
      li.addEventListener("click", () => this.focusRisk(info.risks.find((r) => r.id === li.dataset.id)!)));
  }

  private focusRisk(r: ReliefRisk) {
    if (!r.sub_id) this.map.flyTo({ center: [r.lon, r.lat], zoom: 13, pitch: 60, duration: 1400, essential: true });
    if (r.sub_id) {
      const s = this.state?.substations.find((x) => x.id === r.sub_id);
      if (s) return this.flyToSub(s);
    } else if (r.line_id) {
      const l = this.state?.lines.find((x) => x.id === r.line_id);
      if (l) this.map.once("moveend", () => this.showLine(l, new maplibregl.LngLat(r.lon, r.lat)));
    }
  }

  /** Focus the camera on the actual poste coordinates and open its available data. */
  flyToSub(s: Substation) {
    // Aim at the ground under the poste, not at sea level: otherwise a mountain poste ends up at the screen edge.
    const ground = this.map.queryTerrainElevation([s.lon, s.lat])
      ?? (this.info?.subAlt.get(s.id) ?? 0) * this.cfg.exaggeration;
    this.map.flyTo({ center: [s.lon, s.lat], elevation: ground, zoom: 16.8, pitch: 55, bearing: -30, duration: 1600, essential: true });
    this.map.once("moveend", () => {
      // The camera aims at sea level on a slope: re-centre on the poste as drawn on the relief (its label follows it).
      const el = this.labels.find((m) => m.getElement().dataset.id === s.id)?.getElement();
      const box = this.map.getCanvas().getBoundingClientRect();
      if (el) {
        const r = el.getBoundingClientRect();
        const [dx, dy] = [r.left + r.width / 2 - (box.left + box.width / 2), r.bottom + 14 - (box.top + box.height * 0.6)];
        if (Math.hypot(dx, dy) > 40) {
          this.map.panBy([dx, dy], { duration: 600 });
          this.map.once("moveend", () => this.showSub(s, true));
          return;
        }
      }
      this.showSub(s, true);
    });
  }

  private focusLine(l: LineState) {
    const [lon, lat] = mid(l);
    this.map.flyTo({ center: [lon, lat], zoom: 13.5, pitch: Math.max(this.cfg.pitch, 62), duration: 1300, essential: true });
    this.map.once("moveend", () => this.showLine(l, new maplibregl.LngLat(lon, lat)));
  }

  private riskHtml(r?: ReliefRisk) {
    return r ? `<p class="small" style="border-left:3px solid ${LEVEL_COLORS[r.level]};padding-left:6px">${esc(r.message)}</p>` : "";
  }

  private findingsHtml(pred: (f: Review["findings"][number]) => boolean) {
    const fs = this.review?.findings.filter(pred) ?? [];
    return fs.map((f) => `<p class="small" style="border-left:3px solid ${KIND_COLOR[f.kind]};padding-left:6px"><b>${esc(f.title)}</b><br>${esc(f.message)}</p>`).join("");
  }

  private showSub(s: Substation, close = false) {
    this.selection = { kind: "sub", id: s.id };
    const st = this.state;
    const alt = this.info?.subAlt.get(s.id);
    const risk = this.info?.risks.find((x) => x.sub_id === s.id);
    const rows: string[] = [];
    if (this.displayInfo.coordinates) rows.push(`<tr><td>Coordonn\u00e9es source</td><td>${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}<br><small class="muted">CRS et pr\u00e9cision terrain non fournis par la source</small></td></tr>`);
    if (this.displayInfo.altitude) rows.push(`<tr><td>Altitude DEM estim\u00e9e</td><td>${alt != null ? `~${Math.round(alt)} m (r\u00e9solution limit\u00e9e)` : "Indisponible"}</td></tr>`);
    if (this.displayInfo.voltage) rows.push(`<tr><td>Tension</td><td>${Number.isFinite(s.voltage_kv) && s.voltage_kv > 0 ? `${s.voltage_kv} kV` : "Non renseign\u00e9e"}</td></tr>`);
    if (this.displayInfo.status) rows.push(`<tr><td>\u00c9tat</td><td>${s.active ? "En service dans l'\u00e9tat affich\u00e9" : "Hors service ou inactif"}${s.security ? ` \u00b7 ${esc(SECURITY_LABELS[s.security])}` : ""}</td></tr>`);
    if (this.displayInfo.mw) {
      if (s.kind === "poste") {
        rows.push(`<tr><td>Charge / desservie</td><td>${Number.isFinite(s.load_mw) ? `${s.load_mw.toFixed(1)} MW` : "Non renseign\u00e9e"} / ${Number.isFinite(s.served_mw) ? `${s.served_mw.toFixed(1)} MW` : "Non renseign\u00e9e"}</td></tr>`);
      } else if (s.kind !== "interconnexion") {
        rows.push(`<tr><td>Production affich\u00e9e</td><td>${Number.isFinite(s.gen_mw) ? `${s.gen_mw.toFixed(1)} MW` : "Non renseign\u00e9e"}</td></tr>`);
      } else rows.push(`<tr><td>Puissance de l'interconnexion</td><td>Non renseign\u00e9e sur ce poste</td></tr>`);
    }
    if (this.displayInfo.mva) {
      const transformers = s.transformers ?? [];
      rows.push(`<tr><td>Transformateurs (MVA)</td><td>${transformers.length ? transformers.map((t) => `${esc(t.name)} : ${Number.isFinite(t.mva) ? `${t.mva.toFixed(1)} MVA` : "MVA non renseign\u00e9"}${t.kv ? ` \u00b7 ${esc(t.kv)}` : ""}${t.in_service == null ? "" : t.in_service ? " \u00b7 en service" : " \u00b7 hors service"}`).join("<br>") : "Aucun transformateur renseign\u00e9"}</td></tr>`);
    }
    const connected = st?.lines.filter((line) => line.from_id === s.id || line.to_id === s.id) ?? [];
    if (this.displayInfo.relations) rows.push(`<tr><td>Liaisons connect\u00e9es</td><td>${connected.length ? connected.map((line) => `${esc(line.name)} (${esc(line.id)})`).join("<br>") : "Aucune liaison dans l'\u00e9tat charg\u00e9"}</td></tr>`);
    const constraints = this.displayInfo.alerts ? st?.constraints.filter((item) => item.substation_ids.includes(s.id) && item.type !== "annotation") ?? [] : [];
    const constraintHtml = constraints.map((item) => `<p class="small" style="border-left:3px solid ${LEVEL_COLORS[item.level]};padding-left:6px"><b>${esc(item.title)}</b><br>${esc(item.message)}</p>`).join("");
    const riskHtml = this.displayInfo.alerts ? this.riskHtml(risk) : "";
    const findings = this.layersOn.review ? this.findingsHtml((f) => f.substation_ids.includes(s.id) && f.category !== "meteo") : "";
    if (!this.cb.selectionInSidebar) {
    this.popup.setOffset(close ? [0, -170] : [0, 0]);
    this.popup.setLngLat([s.lon, s.lat]).setHTML(`<h4>${this.identityHtml(s.name, s.id)}</h4>
      <table class="kv">${rows.join("")}</table>
      ${constraintHtml || riskHtml || findings ? `<h5>Alertes et risques</h5>${constraintHtml}${riskHtml}${findings}` : this.displayInfo.alerts ? `<p class="ok small">Aucune alerte connue dans les donn\u00e9es charg\u00e9es.</p>${riskHtml}${findings}` : ""}`).addTo(this.map);
    } else this.popup.remove();
    this.cb.onSub?.(s.id);
  }

  private showLine(l: LineState, at: maplibregl.LngLat) {
    this.selection = { kind: "line", id: l.id };
    const st = this.state;
    const top = this.info?.lineTop.get(l.id);
    const risk = this.info?.risks.find((x) => x.line_id === l.id);
    const rows: string[] = [];
    if (this.displayInfo.status) rows.push(`<tr><td>\u00c9tat</td><td>${esc(STATUS_LABELS[l.status])}</td></tr>`);
    if (this.displayInfo.voltage) rows.push(`<tr><td>Tension</td><td>${Number.isFinite(l.voltage_kv) && l.voltage_kv > 0 ? `${l.voltage_kv} kV` : "Non renseign\u00e9e"}</td></tr>`);
    if (this.displayInfo.capacity) rows.push(`<tr><td>Capacit\u00e9</td><td>${Number.isFinite(l.capacity_mw) && l.capacity_mw > 0 ? `${l.capacity_mw.toFixed(1)} MW` : "Non renseign\u00e9e"}</td></tr>`);
    if (this.displayInfo.loading) rows.push(`<tr><td>Charge</td><td>${l.loading_pct != null && Number.isFinite(l.loading_pct) ? `${l.loading_pct} %` : "Non renseign\u00e9e"}</td></tr>`);
    if (this.displayInfo.mw) rows.push(`<tr><td>Transit</td><td>${l.flow_mw != null && Number.isFinite(l.flow_mw) ? `${l.flow_mw.toFixed(1)} MW (${l.flow_source === "mesure" ? "mesur\u00e9" : l.flow_source === "estime" ? "estim\u00e9" : "source inconnue"})` : "Indisponible \u00e0 cette date"}</td></tr>`);
    if (this.displayInfo.relations) {
      const from = st?.substations.find((sub) => sub.id === l.from_id);
      const to = st?.substations.find((sub) => sub.id === l.to_id);
      rows.push(`<tr><td>Extr\u00e9mit\u00e9s</td><td>${esc(from?.name ?? l.from_id)} (${esc(l.from_id)}) \u2192 ${esc(to?.name ?? l.to_id)} (${esc(l.to_id)})</td></tr>`);
      rows.push(`<tr><td>Longueur charg\u00e9e</td><td>${Number.isFinite(l.length_km) ? `${l.length_km.toFixed(1)} km` : "Non renseign\u00e9e"}</td></tr>`);
    }
    if (this.displayInfo.coordinates) {
      const first = l.geometry[0], last = l.geometry[l.geometry.length - 1];
      rows.push(`<tr><td>Extr\u00e9mit\u00e9s source (lat, lon)</td><td>${first && last ? `${first[0].toFixed(5)}, ${first[1].toFixed(5)} \u2192 ${last[0].toFixed(5)}, ${last[1].toFixed(5)}` : "G\u00e9om\u00e9trie indisponible"}<br><small class="muted">CRS non document\u00e9 ; trac\u00e9 physique non garanti</small></td></tr>`);
    }
    if (this.displayInfo.altitude) rows.push(`<tr><td>Point haut DEM estim\u00e9</td><td>${top ? `~${top.alt} m (r\u00e9solution limit\u00e9e)` : "Indisponible"}</td></tr>`);
    const constraints = this.displayInfo.alerts ? st?.constraints.filter((item) => item.line_ids.includes(l.id) && item.type !== "annotation") ?? [] : [];
    const constraintHtml = constraints.map((item) => `<p class="small" style="border-left:3px solid ${LEVEL_COLORS[item.level]};padding-left:6px"><b>${esc(item.title)}</b><br>${esc(item.message)}</p>`).join("");
    const riskHtml = this.displayInfo.alerts ? this.riskHtml(risk) : "";
    const findings = this.layersOn.review ? this.findingsHtml((f) => f.line_ids.includes(l.id)) : "";
    if (!this.cb.selectionInSidebar) this.popup.setLngLat(at).setHTML(`<h4>${this.identityHtml(l.name, l.id)}</h4><table class="kv">${rows.join("")}</table>
      ${constraintHtml || riskHtml || findings ? `<h5>Alertes et risques</h5>${constraintHtml}${riskHtml}${findings}` : this.displayInfo.alerts ? `<p class="ok small">Aucune alerte connue dans les donn\u00e9es charg\u00e9es.</p>${riskHtml}${findings}` : ""}`).addTo(this.map);
    else this.popup.remove();
    this.cb.onLine?.(l.id);
  }

  // ---------- « Couches » panel (same look as the 2D one; choice kept in this browser) ----------
  private layersOn: Record<string, boolean> = parseLayerState(readLocalPreference("htb-3d-layers"));
  private displayInfo = parseDisplayInfo(readLocalPreference("htb-3d-info"));
  private savedViews = parseSavedViews(readLocalPreference("htb-3d-saved-views"));
  private displayMode: DisplayMode3D = (() => {
    const saved = readLocalPreference("htb-3d-display-mode");
    return ["intelligent", "simplifie", "detaille", "reseau", "infrastructures", "diagnostic", "personnalise"].includes(saved ?? "")
      ? saved as DisplayMode3D : "intelligent";
  })();
  private selectedViewId = "";
  private selection?: { kind: "sub" | "line"; id: string };

  private renderLayers() {
    const el = this.controlsRoot.querySelector<HTMLElement>(".v3d-layers")!;
    const layerCheck = (key: string) => {
      const layer = LAYERS_3D[key];
      return `<label class="check"><input type="checkbox" data-k="${key}" ${this.layersOn[key] !== false ? "checked" : ""}> ${esc(layer.label)}</label>`;
    };
    const infoCheck = (key: DisplayInfoKey) =>
      `<label class="check"><input type="checkbox" data-info="${key}" ${this.displayInfo[key] ? "checked" : ""}> ${esc(DISPLAY_INFO_LABELS[key])}</label>`;
    el.innerHTML = `<details class="v3d-layer-drawer"><summary>Couches 3D</summary><div class="v3d-layer-body"><b>Affichage 3D</b>
      <label class="map-display-choice">Mode
        <select data-3d-mode aria-label="Mode d'affichage 3D">
          <option value="intelligent">Intelligent</option><option value="simplifie">Simplifi&eacute;</option>
          <option value="detaille">D&eacute;taill&eacute;</option><option value="reseau">R&eacute;seau &eacute;lectrique</option>
          <option value="infrastructures">B&acirc;timents et infrastructures</option><option value="diagnostic">Diagnostic et alertes</option>
          <option value="personnalise">Personnalis&eacute;</option>
        </select></label>
      <div class="v3d-layer-actions"><button type="button" data-view-action="all">Tout afficher</button>
        <button type="button" data-view-action="none">Tout masquer</button>
        <button type="button" data-view-action="reset">R&eacute;initialiser</button></div>
      <label class="map-display-choice">Configuration enregistr&eacute;e
        <select data-saved-view aria-label="Configuration 3D enregistr&eacute;e"><option value="">Choisir&hellip;</option></select></label>
      <div class="v3d-save-view"><input type="text" data-view-name maxlength="60" placeholder="Nom de la configuration" aria-label="Nom de la configuration">
        <button type="button" data-view-action="save">Enregistrer</button>
        <button type="button" data-view-action="delete" disabled>Supprimer</button></div>
      <p class="small muted" data-view-message aria-live="polite"></p>
      <details open><summary>Constructions et environnement</summary>
        ${this.cfg.buildings_url ? layerCheck("buildings") : `<label class="check"><input type="checkbox" disabled> Empreintes du b&acirc;ti (source indisponible)</label>`}
        ${layerCheck("hill")}
        <p class="small muted">Hauteurs v&eacute;rifi&eacute;es, toitures/fa&ccedil;ades, parcelles cadastrales et classification des b&acirc;timents : sources non charg&eacute;es. Les empreintes restent &agrave; plat.</p>
      </details>
      <details open><summary>R&eacute;seau &eacute;lectrique</summary>
        ${layerCheck("lines")}${layerCheck("flow")}${layerCheck("subs")}${layerCheck("labels")}${layerCheck("review")}
        <p class="small muted">Positions de pyl&ocirc;nes, poteaux, conducteurs et &eacute;quipements internes des postes : donn&eacute;es physiques indisponibles, rien n'est g&eacute;n&eacute;r&eacute;.</p>
      </details>
      <details><summary>Informations techniques</summary>
        ${(Object.keys(DISPLAY_INFO_LABELS) as DisplayInfoKey[]).map(infoCheck).join("")}
      </details></div></details>`;
    const mode = el.querySelector<HTMLSelectElement>("select[data-3d-mode]")!;
    mode.value = this.displayMode;
    this.updateSavedViewOptions();
    el.addEventListener("change", (event) => {
      const target = event.target as HTMLInputElement | HTMLSelectElement;
      if (target instanceof HTMLInputElement && target.dataset.k) {
        this.layersOn[target.dataset.k] = target.checked;
        this.displayMode = "personnalise";
        this.selectedViewId = "";
        this.persistViewState();
        this.applyLayers();
        this.refreshDisplay();
        this.syncLayerControls();
        this.updateSavedViewOptions();
      } else if (target instanceof HTMLInputElement && target.dataset.info) {
        this.displayInfo[target.dataset.info as DisplayInfoKey] = target.checked;
        this.displayMode = "personnalise";
        this.selectedViewId = "";
        this.persistViewState();
        this.refreshDisplay();
        this.updateSavedViewOptions();
      } else if (target instanceof HTMLSelectElement && target.hasAttribute("data-3d-mode")) {
        if (target.value !== "personnalise") this.applyDisplayMode(target.value as DisplayMode3D);
      } else if (target instanceof HTMLSelectElement && target.dataset.savedView) {
        if (target.value.startsWith("saved:")) this.applySavedView(target.value.slice(6));
      }
    });
    el.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-view-action]");
      if (!button) return;
      switch (button.dataset.viewAction) {
        case "all": this.setAllVisible(true); break;
        case "none": this.setAllVisible(false); break;
        case "reset": this.applyDisplayMode("intelligent"); break;
        case "save": this.saveView(); break;
        case "delete": this.deleteSavedView(); break;
      }
    });
  }

  private persistViewState() {
    try {
      localStorage.setItem("htb-3d-layers", JSON.stringify(this.layersOn));
      localStorage.setItem("htb-3d-info", JSON.stringify(this.displayInfo));
      localStorage.setItem("htb-3d-display-mode", this.displayMode);
    } catch (error) {
      console.warn("Impossible d'enregistrer les préférences 3D dans le stockage local.", error);
    }
  }

  private refreshDisplay() {
    if (this.state) this.drawLabels(this.state);
    if (!this.selection || !this.state) return;
    if (this.selection.kind === "sub") {
      const sub = this.state.substations.find((item) => item.id === this.selection!.id);
      if (sub) this.showSub(sub);
    } else {
      const line = this.state.lines.find((item) => item.id === this.selection!.id);
      if (line) this.showLine(line, this.popup.getLngLat() ?? new maplibregl.LngLat(...mid(line)));
    }
  }

  private syncLayerControls() {
    this.controlsRoot.querySelectorAll<HTMLInputElement>("input[data-k]").forEach((input) => { input.checked = this.layersOn[input.dataset.k!] !== false; });
    this.controlsRoot.querySelectorAll<HTMLInputElement>("input[data-info]").forEach((input) => { input.checked = this.displayInfo[input.dataset.info as DisplayInfoKey]; });
  }

  private setAllVisible(visible: boolean) {
    for (const key of Object.keys(LAYERS_3D)) this.layersOn[key] = visible;
    for (const key of Object.keys(this.displayInfo) as DisplayInfoKey[]) this.displayInfo[key] = visible;
    this.displayMode = "personnalise";
    this.selectedViewId = "";
    this.persistViewState();
    this.applyLayers();
    this.refreshDisplay();
    this.updateSavedViewOptions();
    this.syncLayerControls();
    const mode = this.controlsRoot.querySelector<HTMLSelectElement>("select[data-3d-mode]");
    if (mode) mode.value = this.displayMode;
  }

  private applyDisplayMode(mode: DisplayMode3D) {
    const allLayers = Object.fromEntries(Object.keys(LAYERS_3D).map((key) => [key, true])) as Record<string, boolean>;
    const allInfo = { ...DEFAULT_DISPLAY_INFO };
    const simplifiedLayers = { ...allLayers, flow: false, buildings: false, labels: true };
    const simplifiedInfo: Record<DisplayInfoKey, boolean> = {
      ...DEFAULT_DISPLAY_INFO, names: false, identifiers: true, coordinates: false, altitude: false,
      mw: false, mva: false, voltage: false, capacity: false, loading: false, status: false, relations: false,
    };
    if (mode === "personnalise") return;
    if (mode === "simplifie") { this.layersOn = simplifiedLayers; this.displayInfo = simplifiedInfo; }
    else if (mode === "infrastructures") {
      this.layersOn = { ...allLayers, flow: false, review: false };
      this.displayInfo = { ...simplifiedInfo, names: true, coordinates: true, altitude: true };
    } else if (mode === "reseau") {
      this.layersOn = { ...allLayers, buildings: false };
      this.displayInfo = { ...allInfo, names: false, identifiers: true, coordinates: false, altitude: false };
    } else if (mode === "diagnostic") {
      this.layersOn = { ...allLayers, buildings: false, flow: false };
      this.displayInfo = { ...allInfo, names: false, identifiers: true, coordinates: true, alerts: true, relations: true };
    } else {
      this.layersOn = allLayers;
      this.displayInfo = allInfo;
    }
    this.displayMode = mode;
    this.selectedViewId = "";
    this.persistViewState();
    this.applyLayers();
    this.refreshDisplay();
    this.updateSavedViewOptions();
    this.syncLayerControls();
    const select = this.controlsRoot.querySelector<HTMLSelectElement>("select[data-3d-mode]");
    if (select) select.value = mode;
  }

  private updateSavedViewOptions() {
    const select = this.controlsRoot.querySelector<HTMLSelectElement>("select[data-saved-view]");
    if (!select) return;
    select.innerHTML = `<option value="">Choisir&hellip;</option>${this.savedViews.map((view) => `<option value="saved:${esc(view.id)}">${esc(view.name)}</option>`).join("")}`;
    select.value = this.selectedViewId;
    const deleteButton = this.controlsRoot.querySelector<HTMLButtonElement>('button[data-view-action="delete"]');
    if (deleteButton) deleteButton.disabled = !this.selectedViewId.startsWith("saved:");
  }

  private saveView() {
    const input = this.controlsRoot.querySelector<HTMLInputElement>("input[data-view-name]");
    const name = input?.value.trim().slice(0, 60);
    if (!name) { input?.focus(); return; }
    const message = this.controlsRoot.querySelector<HTMLElement>("[data-view-message]");
    const existing = this.savedViews.find((view) => view.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (existing && !window.confirm("Remplacer la configuration : " + existing.name + " ?")) return;
    const view = existing ? { ...existing } : { id: `view-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, layers: {}, info: { ...DEFAULT_DISPLAY_INFO } };
    view.name = name;
    view.layers = { ...this.layersOn };
    view.info = { ...this.displayInfo };
    const next = existing ? this.savedViews.map((item) => item.id === existing.id ? view : item) : [...this.savedViews, view];
    try { localStorage.setItem("htb-3d-saved-views", JSON.stringify(next)); }
    catch {
      if (message) message.textContent = "Stockage local indisponible ; configuration non enregistrée.";
      return;
    }
    this.savedViews = next;
    if (message) message.textContent = "Configuration enregistrée dans ce navigateur.";
    this.selectedViewId = `saved:${view.id}`;
    this.updateSavedViewOptions();
  }

  private applySavedView(id: string) {
    const saved = this.savedViews.find((view) => view.id === id);
    if (!saved) return;
    this.layersOn = { ...this.layersOn, ...saved.layers };
    this.displayInfo = { ...DEFAULT_DISPLAY_INFO, ...saved.info };
    this.displayMode = "personnalise";
    this.selectedViewId = `saved:${saved.id}`;
    this.persistViewState();
    this.applyLayers();
    this.refreshDisplay();
    const mode = this.controlsRoot.querySelector<HTMLSelectElement>("select[data-3d-mode]");
    if (mode) mode.value = this.displayMode;
    this.updateSavedViewOptions();
    this.syncLayerControls();
  }

  private deleteSavedView() {
    if (!this.selectedViewId.startsWith("saved:")) return;
    const id = this.selectedViewId.slice(6);
    const saved = this.savedViews.find((view) => view.id === id);
    if (!saved || !window.confirm("Supprimer la configuration : " + saved.name + " ?")) return;
    const next = this.savedViews.filter((view) => view.id !== id);
    try { localStorage.setItem("htb-3d-saved-views", JSON.stringify(next)); }
    catch {
      const message = this.controlsRoot.querySelector<HTMLElement>("[data-view-message]");
      if (message) message.textContent = "Stockage local indisponible ; configuration non supprimée.";
      return;
    }
    this.savedViews = next;
    this.selectedViewId = "";
    this.updateSavedViewOptions();
  }

  /** « Légende »: what each colour, point and label of the 3D view means (folded by default, choice kept). */
  private renderLegend() {
    const el = this.controlsRoot.querySelector<HTMLElement>(".v3d-legend")!;
    const line = (c: string, label: string, w = 3) =>
      `<div><svg width="28" height="10"><line x1="0" y1="5" x2="28" y2="5" stroke="${c}" stroke-width="${w}" stroke-linecap="round"/></svg>${esc(label)}</div>`;
    const dot = (c: string, label: string) => `<div><span class="ldot" style="background:${c}"></span>${esc(label)}</div>`;
    const halo = (c: string, label: string) => `<div><span class="ldot halo" style="background:${c};box-shadow:0 0 0 4px ${c}55"></span>${esc(label)}</div>`;
    const tag = (cls: string, text: string, label: string) => `<div><span class="v3d-label ${cls} lg">${esc(text)}</span>${esc(label)}</div>`;
    el.innerHTML = `
      <button class="legend-toggle" title="Afficher / masquer la légende"></button>
      <div class="legend-body">
      <b>Points</b>
      ${dot(SECURITY_COLORS.securise, "Poste sécurisé : au moins 2 chemins (N-1)")}
      ${dot(SECURITY_COLORS.n1_fragile, "Poste en N-1 non garanti : 1 seul chemin")}
      ${dot(SECURITY_COLORS.non_alimente, "Poste non alimenté")}
      ${dot("#00b5e2", "Centrale ou interconnexion (source)")}
      ${dot("#475569", "Site sans production à cet instant")}
      ${dot("#a78bfa", "Ouvrage en projet ou hors service")}
      <b>Lignes</b>
      ${line(STATUS_COLORS.en_service, STATUS_LABELS.en_service)}
      ${line(STATUS_COLORS.degrade, STATUS_LABELS.degrade)}
      ${line(STATUS_COLORS.consignee, STATUS_LABELS.consignee)}
      ${line(STATUS_COLORS.defaut, STATUS_LABELS.defaut)}
      ${line(STATUS_COLORS.ouverte, "Bouclage ouvert")}
      <b>Charge calculée</b>
      ${line("#ffb000", "Charge élevée · seuil " + this.highLoadPct + " %")}
      ${line("#ff3030", "Surcharge · seuil " + this.overloadPct + " %")}
      <div class="small muted">Épaisseur = transit (MW) · tirets blancs = sens du transit</div>
      <b>Étiquettes</b>
      ${tag("", "P04 · ~17 m DEM", "Poste et altitude approximative (DEM)")}
      ${tag("gen", "T2 · 66 MW", "Production à cet instant")}
      <p class="small muted">Bâtiments : empreintes OSM à plat, hauteur inconnue. Aucun pylône ni détail de poste n'est inventé. Activer une étiquette ouvre la fiche du poste.</p>
      <b>Halos</b>
      ${halo(LEVEL_COLORS.alerte, "Risque relief : givre ou accès (alerte)")}
      ${halo(LEVEL_COLORS.critique, "Risque relief critique")}
      ${halo(KIND_COLOR.verifie, "Contre-expertise : problème vérifié")}
      ${halo(KIND_COLOR.hypothese, "Contre-expertise : hypothèse à revoir")}
      ${halo(KIND_COLOR.manquant, "Contre-expertise : preuve manquante")}
      </div>`;
    const btn = el.querySelector<HTMLButtonElement>(".legend-toggle")!;
    const setOpen = (open: boolean) => {
      el.classList.toggle("collapsed", !open);
      btn.textContent = open ? "Légende ▾" : "Légende ▸";
      btn.setAttribute("aria-expanded", String(open));
    };
    setOpen(localStorage.getItem("htb-3d-legend") === "open");
    btn.addEventListener("click", () => {
      const open = el.classList.contains("collapsed");
      localStorage.setItem("htb-3d-legend", open ? "open" : "closed");
      setOpen(open);
    });
  }

  private applyLayers() {
    for (const [k, l] of Object.entries(LAYERS_3D)) {
      const on = this.layersOn[k] !== false;
      if (l.marker) this.host.classList.toggle(`hide-${l.marker}`, !on);
      // isStyleLoaded() stays false while tiles load: rely on getLayer (the style is parsed by "style.load").
      for (const id of l.ids) {
        try { if (this.map.getLayer(id)) this.map.setLayoutProperty(id, "visibility", on ? "visible" : "none"); } catch { /* style not parsed yet */ }
      }
      if (k === "flow") {
        if (on) this.animate();
        else { cancelAnimationFrame(this.anim); this.anim = 0; }
      }
    }
  }

  private setBasemap(bm: Basemap) {
    this.basemap = bm;
    localStorage.setItem("htb-3d-basemap", bm);
    this.controlsRoot.querySelectorAll<HTMLButtonElement>(".v3d-basemap button").forEach((b) => b.classList.toggle("active", b.dataset.bm === bm));
    this.map.setLayoutProperty("sat", "visibility", bm === "satellite" ? "visible" : "none");
    this.map.setLayoutProperty("osm", "visibility", bm === "plan" ? "visible" : "none");
    this.map.setPaintProperty("hill", "hillshade-exaggeration", bm === "satellite" ? HILL_SAT : HILL_MAP);
  }

  resize() {
    this.map.resize();
  }

  zoomIn() { this.map.zoomIn({ duration: 220 }); }
  zoomOut() { this.map.zoomOut({ duration: 220 }); }
  resetOrientation() { this.map.resetNorthPitch({ duration: 280 }); }

  destroy() {
    this.destroyed = true;
    this.reqId++;
    cancelAnimationFrame(this.anim);
    window.clearTimeout(this.labelTimer);
    document.removeEventListener("visibilitychange", this.visibilityChanged);
    closeReview();
    this.map.remove();
    this.host.innerHTML = "";
    if (this.controlsRoot !== this.host) this.controlsRoot.replaceChildren();
  }
}
