import L from "leaflet";
import "leaflet/dist/leaflet.css";

// Every popup pans the map so that it stays clear of the overlays: the Simulation banner on top (~70 px),
// the date card on the right and the dashboard handle at the bottom.
L.Popup.mergeOptions({ autoPanPaddingTopLeft: L.point(16, 80), autoPanPaddingBottomRight: L.point(16, 56) });
import { getMapDisplayMode, isAlertLevelOn, isOn, onAlertFiltersChange, onLayersChange, onMapDisplayChange } from "./layers";
import { clusterScreenItems, placeScreenLabels, type LabelCandidate, type ScreenBox, type ScreenItem, type ScreenSegment } from "./map-declutter";
import { pathLengthMeters, polygonAreaSquareMeters } from "./geodesy";
import { searchNetworkItems, type NetworkSearchItem } from "./map-search";
import { existingLines, htaBlock, lineMid, posteSvg } from "./schema";
import type { AppConfig, Constraint, FlowChange, LineState, NetworkState, Substation } from "./types";
import {
  CONSTRAINT_ICONS, KIND_LABELS, LEVEL_COLORS, SECURITY_COLORS, SECURITY_LABELS, STATUS_COLORS, STATUS_LABELS, TECH_LABELS,
  esc, flowTable, human, mw,
} from "./format";

export interface MapCallbacks {
  onLine?: (l: LineState) => void;
  onSub?: (s: Substation) => void;
  /** Render feature details in the owning side panel instead of over the map canvas. */
  selectionInSidebar?: boolean;
  onCluster?: (content: HTMLElement) => void;
  onMapResult?: (content: HTMLElement | string) => void;
  /** Open / close buttons of the popups (what-if simulation): a line id, "BUS:<poste>" or "TR:<poste>:<transformer>". */
  onToggle?: (id: string) => void;
  isSimulated?: (id: string) => boolean;
  /** False on the read-only Explorer: popups offer "Ouvrir dans Simulation" instead of the manoeuvres. */
  simulating?: () => boolean;
  /** Read-only Explorer: open the Simulation tab, prefilled with these changes (nothing is written). */
  onOpenSim?: (out: string[], select?: { type: "line" | "sub"; id: string }) => void;
  /** Dashboard: drag a poste to PATCH its coordinates. */
  onSubMove?: (id: string, lat: number, lon: number) => void;
}

let mapCfg: AppConfig["map"] = {
  bounds: [[41.36, 8.55], [43.02, 9.58]],
  tiles_url: "/tiles/{z}/{x}/{y}.png",
  tiles_attribution: "© OpenStreetMap contributors",
  labels_min_zoom: 8.5,
  min_zoom: 7,
  max_zoom: 12,
  decluttering: {
    cluster_radius_px: 38,
    zoom_overview_max: 8.5,
    zoom_detail_min: 10.5,
    max_labels_per_viewport: 40,
    collision_padding_px: 4,
    label_debounce_ms: 120,
    default_display_mode: "intelligent",
    label_priority: { critical: 1000, attention: 400, source: 250, standard: 100 },
  },
};
/** Tiles, bounds and label zoom come from config/app.config.json. */
export const setMapConfig = (c: AppConfig["map"]) => (mapCfg = c);

const SEA = new Set(["hvdc", "sous-marin"]);

function lineStyle(l: LineState): L.PolylineOptions {
  const base: L.PolylineOptions = { color: STATUS_COLORS[l.status], weight: 3, opacity: 0.95, interactive: false };
  switch (l.status) {
    case "en_service":
      if (l.sim_closed) return { ...base, weight: 5, dashArray: "14 4" };   // bouclage closed in simulation
      return SEA.has(l.tech) ? { ...base, color: "#4d8dff", dashArray: "10 6" } : { ...base, weight: l.tech === "souterrain" ? 2.5 : 3.2 };
    case "degrade":
      return { ...base, weight: 4, dashArray: "14 5" };
    case "consignee":
      return { ...base, weight: 4.5, dashArray: "8 6" };
    case "defaut":
      return { ...base, weight: 5 };
    case "projet":
      return { ...base, weight: 2, dashArray: "2 8", opacity: 0.85 };
    case "deposee":
      return { ...base, weight: 2, dashArray: "2 6", opacity: 0.35 };
    case "simulee":
      return { ...base, weight: 4.5, dashArray: "4 6" };
    case "ouverte":
      return { ...base, weight: 2.2, dashArray: "1 7", opacity: 0.9 };
  }
}

/** What the simulation button of a line does: open it, or close it when it is a bouclage (normally open). */
export function lineSimAction(l: LineState, isSim: (id: string) => boolean): { id: string; label: string; active: boolean } | null {
  if (l.status === "projet" || l.status === "deposee") return null;
  if (l.normally_open) {
    const id = `CLOSE:${l.id}`;
    if (isSim(id)) return { id, label: "↺ Rouvrir le bouclage", active: true };
    return l.status === "ouverte" ? { id, label: "Fermer le bouclage (simulation)", active: false } : null;
  }
  const active = isSim(l.id);
  return { id: l.id, label: active ? "↺ Refermer la ligne" : "Ouvrir la ligne (simulation)", active };
}

/** Table row describing a bouclage, empty for a normal line. */
export function bouclageRow(l: LineState): string {
  if (!l.normally_open) return "";
  const state = l.sim_closed ? "<b>fermé en simulation</b>" : "normalement ouvert, fermé sur décision de l'opérateur";
  const rule = l.close_above_mw != null ? `<br><small class="muted">fermeture proposée au-delà de ${mw(l.close_above_mw)} de production locale</small>` : "";
  return `<tr><td>Bouclage</td><td>${state}${rule}</td></tr>`;
}

function subStyle(s: Substation): L.CircleMarkerOptions {
  if (!s.active) return { radius: 6, color: "#a78bfa", weight: 1.5, dashArray: "2 3", fillOpacity: 0 };
  if (s.kind === "interconnexion")
    return { radius: 7, color: "#090b10", weight: 2, fillColor: s.is_source ? "#4d8dff" : "#475569", fillOpacity: 1 };
  if (s.kind !== "poste")
    return { radius: 8, color: "#090b10", weight: 2, fillColor: s.is_source ? "#00b5e2" : "#475569", fillOpacity: 1 };
  const sec = s.security ?? "securise";
  return { radius: 7, color: "rgba(9, 11, 16, .85)", weight: 1.5, fillColor: SECURITY_COLORS[sec], fillOpacity: 1, className: sec === "non_alimente" ? "pulse" : "" };
}

function flowText(l: LineState): string {
  if (l.flow_mw == null) return "";
  const src = l.flow_source === "mesure" ? "mesuré" : "estimé";
  return `${mw(Math.abs(l.flow_mw))} (${src})${l.loading_pct != null ? ` · ${l.loading_pct} % de ${mw(l.usable_mw)}` : ""}`;
}

function lineTooltip(l: LineState, critical: boolean): string {
  const label = l.sim_closed ? "Bouclage fermé (simulation)" : STATUS_LABELS[l.status];
  let html = `<b>${esc(l.name)}</b><br>${esc(label)} · ${l.voltage_kv} kV · ${esc(TECH_LABELS[l.tech] ?? l.tech)}`;
  if (l.flow_mw != null) html += `<br>Transit : ${flowText(l)}`;
  if (l.event && l.event.cause) html += `<br><i>${esc(l.event.cause)}</i>`;
  if (l.notes.length) html += `<br>✎ ${l.notes.map(esc).join("<br>✎ ")}`;
  if (critical) html += `<br><span class="warn">⚠ Ligne critique : sa perte isole des postes</span>`;
  return html + `<br><small class="muted">Cliquer pour le détail</small>`;
}

/** Human label of a simulation id. */
export function simLabel(id: string): string {
  if (id.startsWith("BUS:")) return `Jeu de barres 90 kV de ${id.slice(4)}`;
  if (id.startsWith("CLOSE:")) return `Bouclage ${id.slice(6)} fermé`;
  if (id.startsWith("TR:")) {
    const [, sub, tr] = id.split(":");
    return `Transformateur ${tr} de ${sub}`;
  }
  return id;
}

function backupLine(s: Substation): string {
  if (s.backup_mw == null || !s.peak_load_mw) return "";
  const deficit = Math.max(0, s.peak_load_mw - s.backup_mw);
  const season = s.season === "hiver" ? "hiver" : "été";
  const via = s.backup?.hta_from?.length ? ` depuis ${s.backup.hta_from.map(esc).join(", ")}` : "";
  return `<div class="pop-backup ${deficit >= 0.5 ? "partial" : "full"}">⛑ Reprise par le réseau HTA (20 kV)${via} si le poste est coupé :
    ${mw(s.peak_load_mw, 1)} à reprendre, ${mw(s.backup_mw, 1)} reprenables (${season}) →
    ${deficit >= 0.5 ? `<b>déficit ${mw(deficit, 1)}</b>` : "<b>reprise totale</b>"}</div>`;
}

/** Busbar and transformer buttons of the substation popup. */
function simButtons(s: Substation, isSim: (id: string) => boolean): string {
  const bus = `BUS:${s.id}`;
  const btn = (id: string, on: string, off: string) =>
    `<button data-sim="${esc(id)}" class="${isSim(id) ? "" : "primary"}">${isSim(id) ? `↺ ${off}` : on}</button>`;
  return `<h5>Simulation sur le poste</h5><div class="row">
    ${btn(bus, "Consigner le jeu de barres 90 kV", "Refermer le jeu de barres")}
    ${s.transformers.map((t) => btn(`TR:${s.id}:${t.id}`, `Ouvrir ${t.name}`, `Refermer ${t.name}`)).join("")}</div>`;
}

const constraintsOf = (st: NetworkState, pred: (c: Constraint) => boolean) => st.constraints.filter(pred);

function constraintList(cs: Constraint[]): string {
  if (!cs.length) return `<div class="ok small">✓ Aucune contrainte</div>`;
  return `<ul class="pop-list">${cs.map((c) => `<li><span class="dot" style="background:${LEVEL_COLORS[c.level]}"></span>
    <div><b>${esc(c.title)}</b><p class="muted">${esc(c.message)}</p>${
      c.details?.length ? `<ul class="pop-details">${c.details.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}</div></li>`).join("")}</ul>`;
}

export class NetworkMap {
  readonly map: L.Map;
  private layer = L.layerGroup();
  private subLayer = L.layerGroup();
  private labelLayer = L.layerGroup();
  private halo = L.layerGroup();
  private overlay = L.layerGroup();
  private preview = L.layerGroup();
  private pulse = L.layerGroup();
  private markers = new Map<string, L.CircleMarker>();
  private viewportTimer = 0;
  private labelWidths = new Map<string, number>();
  private labelMeasure = document.createElement("canvas").getContext("2d");
  private accessibilityList!: HTMLElement;
  private state?: NetworkState;
  private highlight = new Set<string>();
  private selectedId: string | null = null;
  private searchInput?: HTMLInputElement;
  private searchResults?: HTMLElement;
  private searchMatches: NetworkSearchItem<Substation, LineState>[] = [];
  private measureLayer = L.layerGroup();
  private measureMode: "distance" | "area" | null = null;
  private measurePoints: L.LatLng[] = [];
  private measureOutput?: HTMLElement;
  private distanceButton?: HTMLButtonElement;
  private areaButton?: HTMLButtonElement;

  constructor(private el: HTMLElement, private cb: MapCallbacks = {}, mapToolsHost?: HTMLElement) {
    const minZ = mapCfg.min_zoom ?? 7;
    const maxZ = mapCfg.max_zoom ?? 12;
    const corsica = L.latLngBounds(mapCfg.bounds);
    this.map = L.map(el, {
      // The network has many polylines and hit targets. Canvas keeps pan and zoom responsive
      // when the complete state is redrawn, while Leaflet still handles pointer events.
      preferCanvas: true,
      zoomControl: !mapToolsHost,
      zoomSnap: 0.25,
      minZoom: minZ,
      maxZoom: maxZ,
      maxBounds: mapCfg.max_bounds ? L.latLngBounds(mapCfg.max_bounds) : corsica.pad(0.2),
      maxBoundsViscosity: 0.85,
    });
    this.fitCorsica();
    // Near the edge of maxBounds (north of the island) the map cannot pan enough for a tall popup.
    // Measured once, before the first paint (popupopen is synchronous): the popup opens directly at the
    // right height and its content scrolls, instead of showing in full and then shrinking.
    this.map.on("popupopen", (e) => {
      const el = e.popup.getElement();
      const content = el?.querySelector<HTMLElement>(".leaflet-popup-content");
      const at = e.popup.getLatLng();
      if (!el || !content || !at) return;
      const room = document.body.classList.contains("sim-mode") ? 80 : 16;   // Simulation banner
      const bounds = this.map.options.maxBounds as L.LatLngBounds | undefined;
      // how far the auto-pan can still move the map down before hitting maxBounds
      const canPan = bounds ? Math.max(0, -this.map.latLngToContainerPoint([bounds.getNorth(), at.lng]).y) : 1e4;
      const chrome = el.offsetHeight - content.offsetHeight + 10;
      const avail = this.map.latLngToContainerPoint(at).y + canPan - room - chrome;
      if (content.offsetHeight <= avail) return;
      content.style.maxHeight = `${Math.max(140, Math.floor(avail))}px`;
      content.style.overflowY = "auto";
      e.popup.update();
    });
    // Same-origin /tiles/ (nginx or Vite proxy OSM, then cache). Dark relief: CSS filter on .map-tiles.
    L.tileLayer(mapCfg.tiles_url, {
      attribution: mapCfg.tiles_attribution,
      minZoom: minZ,
      maxZoom: maxZ,
      maxNativeZoom: maxZ,
      keepBuffer: 1,
      updateWhenZooming: false,
      updateWhenIdle: true,
      className: "map-tiles",
    }).addTo(this.map);
    this.halo.addTo(this.map);
    this.layer.addTo(this.map);
    this.subLayer.addTo(this.map);
    this.overlay.addTo(this.map);
    this.labelLayer.addTo(this.map);
    this.accessibilityList = document.createElement("div");
    this.accessibilityList.className = "map-a11y-list";
    this.accessibilityList.setAttribute("aria-label", "Accès clavier aux postes de la carte");
    this.el.parentElement?.appendChild(this.accessibilityList);
    this.pulse.addTo(this.map);
    this.preview.addTo(this.map);
    this.measureLayer.addTo(this.map);
    this.installMapTools(mapToolsHost);
    const zoomClass = () => el.classList.toggle("zoom-low", this.map.getZoom() < mapCfg.labels_min_zoom);
    this.map.on("zoomend", zoomClass);
    zoomClass();
    onLayersChange(() => this.state && this.render(this.state, this.highlight));
    onMapDisplayChange(() => this.state && this.render(this.state, this.highlight));
    onAlertFiltersChange(() => this.state && this.render(this.state, this.highlight));
    this.map.on("moveend zoomend resize", () => this.scheduleViewportRender());
  }

  private installMapTools(host?: HTMLElement) {
    const makeRoot = (inMap: boolean) => {
      const root = L.DomUtil.create("div", inMap ? "leaflet-control map-tools" : "map-tools");
      const stamp = L.Util.stamp(this.map);
      const bodyId = "map-tools-body-" + stamp;
      root.innerHTML = '<button type="button" class="map-tools-toggle" aria-expanded="false" aria-controls="' + bodyId + '">Outils carte</button>' +
        '<div class="map-tools-body" id="' + bodyId + '" hidden>' +
        '<label class="sr-only" for="map-search-' + stamp + '">Rechercher un poste ou une ligne</label>' +
        '<input type="search" id="map-search-' + stamp + '" placeholder="Poste ou ligne…" autocomplete="off" aria-label="Rechercher un poste ou une ligne">' +
      '<div class="map-search-results" role="region" aria-label="Résultats de recherche" aria-live="polite"></div>' +
        '<div class="map-tool-actions"><button type="button" data-measure="distance" aria-pressed="false">Distance</button>' +
        '<button type="button" data-measure="area" aria-pressed="false">Surface</button>' +
        '<button type="button" data-measure="clear">Effacer</button></div>' +
        '<output class="map-measure-output" aria-live="polite"></output></div>';
      this.searchInput = root.querySelector<HTMLInputElement>('input[type="search"]')!;
      this.searchResults = root.querySelector<HTMLElement>(".map-search-results")!;
      this.measureOutput = root.querySelector<HTMLElement>(".map-measure-output")!;
      this.distanceButton = root.querySelector<HTMLButtonElement>('[data-measure="distance"]')!;
      this.areaButton = root.querySelector<HTMLButtonElement>('[data-measure="area"]')!;
      const toggle = root.querySelector<HTMLButtonElement>(".map-tools-toggle")!;
      const body = root.querySelector<HTMLElement>(".map-tools-body")!;
      toggle.addEventListener("click", () => {
        const expanded = toggle.getAttribute("aria-expanded") === "true";
        toggle.setAttribute("aria-expanded", String(!expanded));
        body.hidden = expanded;
        if (!expanded) this.searchInput?.focus();
      });
      this.searchInput.addEventListener("input", () => this.renderSearchResults());
      this.searchInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && this.searchMatches.length) {
          event.preventDefault();
          this.selectSearchResult(0);
        } else if (event.key === "ArrowDown") {
          this.searchResults?.querySelector<HTMLButtonElement>("button")?.focus();
        }
      });
      root.addEventListener("click", (event) => {
        const target = event.target as HTMLElement;
        const result = target.closest<HTMLButtonElement>("button[data-match]");
        if (result) {
          this.selectSearchResult(Number(result.dataset.match));
          return;
        }
        const action = target.closest<HTMLButtonElement>("button[data-measure]")?.dataset.measure;
        if (action === "distance" || action === "area") this.setMeasureMode(action);
        else if (action === "clear") this.clearMeasurement();
      });
      L.DomEvent.disableClickPropagation(root);
      L.DomEvent.disableScrollPropagation(root);
      return root;
    };
    if (host) host.appendChild(makeRoot(false));
    else {
      const control = new L.Control({ position: "bottomleft" });
      control.onAdd = () => makeRoot(true);
      control.addTo(this.map);
    }
    this.map.getContainer().addEventListener("click", (event) => {
      if (!this.measureMode || !(event.target instanceof Element) || event.target.closest(".leaflet-control, .leaflet-popup")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.addMeasurePoint(this.map.mouseEventToLatLng(event));
    }, true);
  }

  private renderSearchResults() {
    const root = this.searchResults;
    const query = this.searchInput?.value.trim();
    if (!root || !this.state || !query) {
      this.searchMatches = [];
      root?.replaceChildren();
      if (root) root.hidden = true;
      return;
    }
    const candidates: NetworkSearchItem<Substation, LineState>[] = [
      ...this.state.substations.map((value) => ({ kind: "sub" as const, value })),
      ...this.state.lines.map((value) => ({ kind: "line" as const, value })),
    ];
    this.searchMatches = searchNetworkItems(candidates, query, 8);
    root.replaceChildren();
    root.hidden = false;
    if (!this.searchMatches.length) {
      const empty = document.createElement("span");
      empty.className = "small muted";
      empty.textContent = "Aucun équipement correspondant.";
      root.append(empty);
      return;
    }
    this.searchMatches.forEach((item, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.match = String(index);
      button.textContent = (item.kind === "sub" ? "Poste" : "Ligne") + " · " + item.value.id + " · " + item.value.name;
      root.append(button);
    });
  }

  private selectSearchResult(index: number) {
    const result = this.searchMatches[index];
    if (!result) return;
    if (this.searchInput) this.searchInput.value = result.value.name + " (" + result.value.id + ")";
    if (this.searchResults) this.searchResults.hidden = true;
    this.searchMatches = [];
    if (result.kind === "sub") this.focusSub(result.value.id);
    else this.focusLineDetails(result.value);
  }

  private focusLineDetails(line: LineState) {
    let opened = false;
    const open = () => {
      if (opened) return;
      opened = true;
      const state = this.state;
      if (!state) return;
      const current = state.lines.find((candidate) => candidate.id === line.id);
      if (!current) return;
      const critical = state.analysis.critical_lines.some((item) => item.line_id === current.id);
      this.cb.onLine?.(current);
      if (this.cb.selectionInSidebar) { this.map.closePopup(); return; }
      L.popup({ maxWidth: 380, className: "pop" }).setLatLng(lineMid(current))
        .setContent(this.linePopup(current, state, critical)).openOn(this.map);
    };
    const bounds = L.latLngBounds(line.geometry);
    const needsMove = this.map.getZoom() < 9.5 || !this.map.getBounds().contains(bounds);
    if (!needsMove) { this.focusLine(line); open(); return; }
    this.map.once("moveend", open);
    this.focusLine(line);
    window.setTimeout(open, 800);
  }

  private setMeasureMode(mode: "distance" | "area") {
    if (this.measureMode === mode) {
      this.measureMode = null;
      this.updateMeasureControls();
      return;
    }
    this.measurePoints = [];
    this.measureLayer.clearLayers();
    this.measureMode = mode;
    this.map.closePopup();
    this.measureOutput!.textContent = this.measureMode
      ? "Cliquez sur la carte pour ajouter des sommets."
      : "Outil de mesure désactivé.";
    this.updateMeasureControls();
  }

  private clearMeasurement() {
    this.measurePoints = [];
    this.measureLayer.clearLayers();
    this.measureOutput!.textContent = this.measureMode ? "Mesure effacée. Cliquez pour recommencer." : "";
  }

  private updateMeasureControls() {
    if (this.distanceButton) this.distanceButton.setAttribute("aria-pressed", String(this.measureMode === "distance"));
    if (this.areaButton) this.areaButton.setAttribute("aria-pressed", String(this.measureMode === "area"));
    this.map.getContainer().classList.toggle("is-measuring", this.measureMode !== null);
  }

  private addMeasurePoint(point: L.LatLng) {
    if (this.measurePoints.length >= 500) {
      this.measureOutput!.textContent = "Limite de 500 sommets atteinte ; effacez la mesure pour recommencer.";
      return;
    }
    this.measurePoints.push(point);
    this.measureLayer.clearLayers();
    if (this.measureMode === "distance" && this.measurePoints.length > 1)
      L.polyline(this.measurePoints, { color: "#e85d04", weight: 3, dashArray: "6 5", interactive: false }).addTo(this.measureLayer);
    if (this.measureMode === "area" && this.measurePoints.length > 2)
      L.polygon(this.measurePoints, { color: "#e85d04", weight: 2, fillColor: "#fb923c", fillOpacity: 0.18, interactive: false }).addTo(this.measureLayer);
    for (const point of this.measurePoints) L.marker(point, {
      interactive: false, keyboard: false,
      icon: L.divIcon({ className: "map-measure-point", html: "", iconSize: [12, 12], iconAnchor: [6, 6] }),
    }).addTo(this.measureLayer);
    const coordinates = this.measurePoints.map((point) => [point.lat, point.lng] as const);
    const format = (value: number, digits = 1) => new Intl.NumberFormat("fr-FR", { maximumFractionDigits: digits }).format(value);
    try {
      if (this.measureMode === "distance") {
        const meters = pathLengthMeters(coordinates);
        this.measureOutput!.textContent = this.measurePoints.length < 2 ? "Distance WGS84 : ajoutez un autre point." :
          "Distance WGS84 cumulée : " + (meters < 1000 ? format(meters) + " m" : format(meters / 1000, 3) + " km");
      } else if (this.measurePoints.length < 3) {
        this.measureOutput!.textContent = "Surface : ajoutez au moins trois sommets.";
      } else {
        const area = polygonAreaSquareMeters(coordinates);
        this.measureOutput!.textContent = "Surface approximative (ellipsoïde authalique WGS84) : " +
          (area < 1000000 ? format(area) + " m²" : area < 1e8 ? format(area / 10000, 3) + " ha" : format(area / 1e6, 3) + " km²");
      }
    } catch {
      this.measureOutput!.textContent = this.measureMode === "distance"
        ? "Distance indisponible pour ces coordonnées."
        : "Surface indisponible : vérifiez les intersections ou effacez le tracé.";
    }
  }

  render(state: NetworkState, highlight: Set<string> = new Set()) {
    this.state = state;
    this.highlight = highlight;
    this.renderSearchResults();
    this.renderAccessibleList(state);
    this.layer.clearLayers();
    this.subLayer.clearLayers();
    this.labelLayer.clearLayers();
    this.halo.clearLayers();
    this.overlay.clearLayers();
    this.markers.clear();
    const critical = new Set(state.analysis.critical_lines.map((c) => c.line_id));
    this.el.classList.toggle("no-labels", !isOn("noms"));

    const mode = getMapDisplayMode();
    if (isOn("lignes")) for (const l of state.lines) this.drawLine(l, state, critical.has(l.id), highlight.has(l.id));
    if (mode !== "simplifie" && isOn("transits")) this.drawFlows(state);
    if (isOn("postes")) this.drawSubstations(state);
    // Critical constraints remain signalled even when the ordinary constraints layer is hidden.
    if (isOn("contraintes") || mode === "simplifie") this.drawConstraints(state);
    else this.drawConstraints(state, true);
    if (mode !== "simplifie" && isOn("annotations")) this.drawNotes(state);
    if (isOn("reprise_hta")) this.drawHta(state);
    this.drawPulse();
  }

  /** Orange blink on the selected line (dashboard N-1 click, map click, detail). */
  setSelected(id: string | null) {
    this.selectedId = id;
    this.drawPulse();
  }

  private drawPulse() {
    this.pulse.clearLayers();
    const l = this.selectedId && this.state?.lines.find((x) => x.id === this.selectedId);
    if (!l) return;
    L.polyline(l.geometry, {
      color: "#FE5815", weight: 7, opacity: 0.55, interactive: false, className: "sel-pulse",
    }).addTo(this.pulse);
    L.polyline(l.geometry, {
      color: "#FE5815", weight: 3, opacity: 0.7, dashArray: "18 16", interactive: false, className: "sel-dash",
    }).addTo(this.pulse);
  }

  /** Cut postes: dashed 20 kV takeover links from the neighbouring postes still supplied. */
  private drawHta(st: NetworkState) {
    const subs = new Map(st.substations.map((s) => [s.id, s]));
    for (const s of st.substations) {
      const b = s.backup;
      if (s.security !== "non_alimente" || !b) continue;
      const color = b.full ? "#88D910" : "#ffb000";
      for (const id of b.hta_from) {
        const n = subs.get(id);
        if (!n) continue;
        L.polyline([[n.lat, n.lon], [s.lat, s.lon]], { color, weight: 2.5, dashArray: "2 6", opacity: 0.95, className: "hta-link" })
          .bindTooltip(`Reprise par le réseau HTA (20 kV) depuis ${esc(n.name)} vers ${esc(s.name)}`, { sticky: true, className: "tip" })
          .addTo(this.halo);
      }
      L.marker([s.lat, s.lon], {
        interactive: false,
        icon: L.divIcon({
          className: `hta-badge ${b.full ? "full" : "partial"}`,
          html: `HTA ${b.backup_mw.toFixed(1)} / ${b.need_mw.toFixed(1)} MW${b.full ? "" : ` · −${b.deficit_mw.toFixed(1)}`}`,
          iconSize: undefined,
          iconAnchor: [-12, 26],
        }),
      }).addTo(this.overlay);
    }
  }

  private drawLine(l: LineState, st: NetworkState, critical: boolean, highlighted: boolean) {
    if (highlighted)
      L.polyline(l.geometry, { color: "#e879f9", weight: 14, opacity: 0.4, interactive: false }).addTo(this.halo);
    else if (critical && isOn("fragilites"))
      L.polyline(l.geometry, { color: "#fde047", weight: 11, opacity: 0.16, interactive: false, className: "crit-halo" }).addTo(this.halo);
    const style = lineStyle(l);
    L.polyline(l.geometry, style).addTo(this.layer);
    // wide invisible line = comfortable hit area (no default Leaflet blue)
    const hit = L.polyline(l.geometry, { weight: 16, opacity: 0, color: "transparent", className: "hit" }).addTo(this.layer);
    hit.bindTooltip(lineTooltip(l, critical), { sticky: true, className: "tip" });
    hit.on("click", (e: L.LeafletMouseEvent) => {
      this.cb.onLine?.(l);
      if (this.cb.selectionInSidebar) { this.map.closePopup(); return; }
      L.popup({ maxWidth: 380, className: "pop" }).setLatLng(e.latlng).setContent(this.linePopup(l, st, critical)).openOn(this.map);
    });
  }

  private linePopup(l: LineState, st: NetworkState, critical: boolean): HTMLElement {
    const names = new Map(st.substations.map((s) => [s.id, s.id]));
    const sim = this.cb.simulating?.() ?? true;
    const action = (sim ? this.cb.onToggle : this.cb.onOpenSim) ? lineSimAction(l, sim ? this.cb.isSimulated ?? (() => false) : () => false) : null;
    const div = document.createElement("div");
    div.innerHTML = `<h4>${esc(l.name)}</h4>
      <div class="pop-status" style="--c:${STATUS_COLORS[l.status]}">${esc(l.sim_closed ? "Bouclage fermé (simulation)" : STATUS_LABELS[l.status])}</div>
      <table class="kv">
        <tr><td>Extrémités</td><td>${esc(names.get(l.from_id))} ↔ ${esc(names.get(l.to_id))}</td></tr>
        ${bouclageRow(l)}
        <tr><td>Capacité</td><td>${mw(l.capacity_mw)}${l.limit_pct < 100 && l.limit_pct > 0 ? ` → limitée à ${l.limit_pct} % (${mw(l.usable_mw)})` : ""}</td></tr>
        ${l.flow_mw != null ? `<tr><td>Transit</td><td>${flowText(l)}</td></tr>` : ""}
        ${l.event ? `<tr><td>Motif</td><td>${esc(l.event.cause)}</td></tr><tr><td>Période</td><td>${human(l.event.start_ts)} → ${human(l.event.end_ts)}</td></tr>` : ""}
        ${l.notes.length ? `<tr><td>Annotations</td><td>${l.notes.map(esc).join("<br>")}</td></tr>` : ""}
      </table>
      ${critical ? `<p class="warn small">⚠ Ligne critique : son ouverture isolerait des postes.</p>` : ""}
      <h5>Contraintes liées</h5>${constraintList(constraintsOf(st, (c) => c.line_ids.includes(l.id) && c.type !== "annotation" && c.type !== "consigne"))}
      ${l.constraint_texts?.length ? `<h5>Contraintes d'exploitation à l'ouverture (${l.constraint_texts.length})</h5>
        <ul class="pop-details">${l.constraint_texts.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
      ${action ? (sim
        ? `<button class="${action.active ? "" : "primary"} pop-btn">${action.label}</button>`
        : `<button class="pop-btn sim-link" title="Préremplit un essai dans l'onglet Simulation : ${esc(action.label.replace(" (simulation)", "").toLowerCase())}. Rien n'est écrit.">Ouvrir dans Simulation</button>`) : ""}`;
    div.querySelector(".pop-btn")?.addEventListener("click", () => {
      this.map.closePopup();
      if (!action) return;
      if (sim) this.cb.onToggle?.(action.id);
      else this.cb.onOpenSim?.([action.id], { type: "line", id: l.id });
    });
    return div;
  }

  private skipSubClick = new Set<string>();

  private scheduleViewportRender() {
    window.clearTimeout(this.viewportTimer);
    const delay = Math.max(0, mapCfg.decluttering?.label_debounce_ms ?? 120);
    this.viewportTimer = window.setTimeout(() => {
      this.viewportTimer = 0;
      if (this.state && isOn("postes")) this.drawSubstations(this.state);
    }, delay);
  }

  private enableSubDrag(m: L.CircleMarker, s: Substation) {
    m.on("mousedown", (e: L.LeafletMouseEvent) => {
      this.map.dragging.disable();
      const start = e.latlng;
      const move = (ev: L.LeafletMouseEvent) => m.setLatLng(ev.latlng);
      const up = (ev: L.LeafletMouseEvent) => {
        this.map.off("mousemove", move);
        this.map.off("mouseup", up);
        this.map.dragging.enable();
        if (start.distanceTo(ev.latlng) > 8) {
          this.skipSubClick.add(s.id);
          this.map.closePopup();
          this.cb.onSubMove?.(s.id, ev.latlng.lat, ev.latlng.lng);
        }
      };
      this.map.on("mousemove", move);
      this.map.on("mouseup", up);
    });
  }

  private drawSub(s: Substation, st: NetworkState) {
    const m = L.circleMarker([s.lat, s.lon], subStyle(s)).addTo(this.subLayer);
    m.bindTooltip(esc(s.name), { direction: "top", className: "tip" });
    m.on("click", () => {
      if (this.skipSubClick.delete(s.id)) return;
      this.openSubDetails(s, m);
    });
    if (this.cb.onSubMove) this.enableSubDrag(m, s);
    this.markers.set(s.id, m);
    if (getMapDisplayMode() !== "simplifie" && isOn("transformateurs") && s.transformers?.length) {
      const transformerValues = s.transformers.map((t) => `${t.name}: ${t.mva.toFixed(1)} MVA`).join(" · ");
      L.marker([s.lat, s.lon], {
        interactive: false,
        icon: L.divIcon({ className: "tr-badge", html: `<span title="${esc(transformerValues)}">${s.transformers.length} TR · ${esc(transformerValues)}</span>`, iconSize: undefined, iconAnchor: [-10, -8] }),
      }).addTo(this.subLayer);
    }
  }

  private labelWidth(text: string): number {
    const cached = this.labelWidths.get(text);
    if (cached != null) return cached;
    if (this.labelMeasure) this.labelMeasure.font = "700 12px system-ui, sans-serif";
    const measured = this.labelMeasure?.measureText(text).width ?? text.length * 7;
    const width = Math.ceil(Math.max(28, measured + 12));
    this.labelWidths.set(text, width);
    return width;
  }

  /** Rebuild only visible poste markers/clusters and labels after a settled camera change. */
  private drawSubstations(st: NetworkState) {
    this.subLayer.clearLayers();
    this.labelLayer.clearLayers();
    this.markers.clear();

    const cfg = mapCfg.decluttering ?? {
      cluster_radius_px: 38, zoom_overview_max: 8.5, zoom_detail_min: 10.5,
      max_labels_per_viewport: 40, collision_padding_px: 4, label_debounce_ms: 120,
      default_display_mode: "intelligent" as const,
      label_priority: { critical: 1000, attention: 400, source: 250, standard: 100 },
    };
    const mode = getMapDisplayMode();
    const zoom = this.map.getZoom();
    const size = this.map.getSize();
    const margin = cfg.cluster_radius_px + 48;
    const inViewport: {
      sub: Substation;
      point: L.Point;
      alerts: Set<Constraint["level"]>;
      alertIds?: Record<Constraint["level"], Set<string>>;
    }[] = [];
    const alertIdsBySub = new Map<string, Record<Constraint["level"], Set<string>>>();
    for (const constraint of st.constraints) for (const id of constraint.substation_ids) {
      if (constraint.type === "annotation") continue;
      if (!alertIdsBySub.has(id)) alertIdsBySub.set(id, { critique: new Set(), alerte: new Set(), info: new Set() });
      alertIdsBySub.get(id)![constraint.level].add(constraint.id);
    }
    for (const sub of st.substations) {
      const point = this.map.latLngToContainerPoint([sub.lat, sub.lon]);
      if (point.x < -margin || point.y < -margin || point.x > size.x + margin || point.y > size.y + margin) continue;
      const sourceAlertIds = alertIdsBySub.get(sub.id);
      const alerts = new Set<Constraint["level"]>();
      if (sourceAlertIds) for (const level of ["critique", "alerte", "info"] as const)
        if (sourceAlertIds[level].size) alerts.add(level);
      inViewport.push({ sub, point, alerts, alertIds: sourceAlertIds });
    }

    let clusterRadius = cfg.cluster_radius_px;
    if (mode === "simplifie") clusterRadius = Math.max(clusterRadius, 46);
    else if (mode === "detaille" || (mode === "intelligent" && zoom >= cfg.zoom_detail_min))
      clusterRadius = Math.min(16, clusterRadius * 0.42);
    const items: ScreenItem[] = inViewport.map(({ sub, point, alerts, alertIds }) => ({
      id: sub.id, x: point.x, y: point.y, group: sub.kind, type: sub.kind, alerts: [...alerts],
      alertIds: alertIds ? Object.fromEntries((Object.keys(alertIds) as Constraint["level"][]).map((level) => [level, [...alertIds[level]]])) : undefined,
    }));
    const grouped = clusterScreenItems(items, clusterRadius);
    const subsById = new Map(inViewport.map((item) => [item.sub.id, item.sub]));
    const obstacles: ScreenBox[] = [];
    const labels: LabelCandidate[] = [];
    const subPoint = new Map(inViewport.map((item) => [item.sub.id, item.point]));

    for (const item of grouped.singles) {
      const sub = subsById.get(item.id)!;
      const point = subPoint.get(item.id)!;
      this.drawSub(sub, st);
      const radius = sub.active ? (sub.kind === "poste" ? 9 : 10) : 8;
      obstacles.push({ x: point.x - radius, y: point.y - radius, width: radius * 2, height: radius * 2 });
      const alerts = alertIdsBySub.has(sub.id)
        ? new Set((Object.keys(alertIdsBySub.get(sub.id)!) as Constraint["level"][]).filter((level) => alertIdsBySub.get(sub.id)![level].size))
        : new Set<Constraint["level"]>();
      const protectedLabel = alerts.has("critique");
      const priority = protectedLabel ? cfg.label_priority.critical : sub.security === "non_alimente" || sub.security === "n1_fragile"
        ? cfg.label_priority.attention : sub.is_source || sub.kind !== "poste" ? cfg.label_priority.source : cfg.label_priority.standard;
      const showByMode = mode === "simplifie" ? priority >= 250
        : mode === "intelligent" ? (zoom <= cfg.zoom_overview_max ? protectedLabel
          : zoom < cfg.zoom_detail_min ? priority >= 250 : true)
        : true;
      if (isOn("noms") && showByMode && (zoom >= mapCfg.labels_min_zoom || protectedLabel)) {
        const text = sub.name.replace(/^Poste /, "").replace(/ \(.*\)$/, "");
        labels.push({
          id: sub.id, x: point.x, y: point.y, width: this.labelWidth(text), height: 20,
          priority, protected: protectedLabel,
        });
      }
    }

    for (const cluster of grouped.clusters) {
      const members = cluster.ids.map((id) => subsById.get(id)!).filter(Boolean);
      const at = this.map.containerPointToLatLng([cluster.x, cluster.y]);
      const critical = cluster.alertCounts.critique;
      const otherAlerts = cluster.alertCounts.alerte + cluster.alertCounts.info;
      const alertCount = cluster.alertCounts.critique + otherAlerts;
      const typeSummary = Object.entries(cluster.typeCounts).map(([type, count]) => `${count} ${KIND_LABELS[type] ?? type}`).join(", ");
      const aria = `${cluster.count} \u00e9quipements regroup\u00e9s : ${typeSummary}, ${critical} critique(s), ${cluster.alertCounts.alerte} alerte(s), ${cluster.alertCounts.info} information(s). Activer pour zoomer ou choisir un \u00e9quipement.`;
      const marker = L.marker(at, {
        title: aria,
        keyboard: true,
        icon: L.divIcon({
          className: "smart-cluster-host",
          html: `<span class="smart-cluster${critical ? " has-critical" : alertCount ? " has-alert" : ""}" role="img" aria-label="${esc(aria)}"><b>${cluster.count}</b>${critical ? `<small class="crit">!${critical}</small>` : ""}${cluster.alertCounts.alerte ? `<small class="alert">A${cluster.alertCounts.alerte}</small>` : ""}${cluster.alertCounts.info ? `<small class="info">i${cluster.alertCounts.info}</small>` : ""}</span>`,
          iconSize: [40, 40], iconAnchor: [20, 20],
        }),
      }).addTo(this.subLayer);
      marker.on("click", () => this.openCluster(cluster.ids, members, at));
      obstacles.push({ x: cluster.x - 22, y: cluster.y - 22, width: 44, height: 44 });
    }

    // Reserve room around the alert badges drawn by the separate constraints layer.
    for (const constraint of st.constraints) {
      if (constraint.type === "annotation") continue;
      const sub = constraint.substation_ids.map((id) => subsById.get(id)).find(Boolean);
      const line = constraint.line_ids.map((id) => st.lines.find((candidate) => candidate.id === id)).find(Boolean);
      if (!sub && !line) continue;
      const point = sub ? this.map.latLngToContainerPoint([sub.lat, sub.lon]) : this.map.latLngToContainerPoint(lineMid(line!));
      obstacles.push(sub
        ? { x: point.x + 3, y: point.y - 28, width: 24, height: 24 }
        : { x: point.x - 12, y: point.y - 12, width: 24, height: 24 });
    }

    const lineSegments: ScreenSegment[] = isOn("lignes") ? this.visibleLineSegments(st, size, margin) : [];
    const candidates = mode === "simplifie" ? Math.min(16, cfg.max_labels_per_viewport) : cfg.max_labels_per_viewport;
    const layout = placeScreenLabels(labels, obstacles, {
      collisionPaddingPx: cfg.collision_padding_px,
      gapPx: 6,
      maxLabels: candidates,
      viewport: { minX: 0, minY: 0, maxX: size.x, maxY: size.y },
      lineSegments,
    });
    const byId = new Map(inViewport.map((item) => [item.sub.id, item]));
    for (const placement of layout.placed) {
      const entry = byId.get(placement.id)!;
      const anchor = entry.point;
      const endX = Math.max(placement.x, Math.min(anchor.x, placement.x + placement.width));
      const endY = Math.max(placement.y, Math.min(anchor.y, placement.y + placement.height));
      if (Math.hypot(endX - anchor.x, endY - anchor.y) > 30) {
        const end = this.map.containerPointToLatLng([endX, endY]);
        L.polyline([[entry.sub.lat, entry.sub.lon], end], {
          color: "#64748b", weight: 1, opacity: 0.65, interactive: false, className: "smart-label-leader",
        }).addTo(this.labelLayer);
      }
      const text = entry.sub.name.replace(/^Poste /, "").replace(/ \(.*\)$/, "");
      const point = this.map.containerPointToLatLng([placement.x, placement.y]);
      const label = L.marker(point, {
        title: entry.sub.name,
        interactive: true,
        keyboard: true,
        zIndexOffset: 1000,
        icon: L.divIcon({
          className: `smart-map-label${entry.alerts.has("critique") ? " is-critical" : ""}${entry.sub.security === "non_alimente" ? " is-off" : ""}`,
          html: `<span>${esc(text)}</span>`,
          iconSize: [placement.width, placement.height],
          iconAnchor: [0, 0],
        }),
      }).addTo(this.labelLayer);
      label.on("click", () => this.openSubDetails(entry.sub));
    }
  }

  private renderAccessibleList(st: NetworkState) {
    this.accessibilityList.innerHTML = `<details><summary>Équipements (${st.substations.length})</summary><div>${st.substations.map((sub) =>
      `<button type="button" data-sub-id="${esc(sub.id)}">${esc(sub.name)} · ${esc(KIND_LABELS[sub.kind] ?? sub.kind)}</button>`).join("")}</div></details>`;
    this.accessibilityList.querySelectorAll<HTMLButtonElement>("button[data-sub-id]").forEach((button) => button.addEventListener("click", () => {
      this.focusSub(button.dataset.subId!);
    }));
  }

  private visibleLineSegments(st: NetworkState, size: L.Point, margin: number): ScreenSegment[] {
    const view = this.map.getBounds().pad(0.08);
    const out: ScreenSegment[] = [];
    for (const line of st.lines) for (let i = 0; i + 1 < line.geometry.length; i++) {
      const [aLat, aLon] = line.geometry[i];
      const [bLat, bLon] = line.geometry[i + 1];
      if (Math.max(aLat, bLat) < view.getSouth() || Math.min(aLat, bLat) > view.getNorth() ||
          Math.max(aLon, bLon) < view.getWest() || Math.min(aLon, bLon) > view.getEast()) continue;
      const a = this.map.latLngToContainerPoint([aLat, aLon]);
      const b = this.map.latLngToContainerPoint([bLat, bLon]);
      if (Math.max(a.x, b.x) < -margin || Math.min(a.x, b.x) > size.x + margin ||
          Math.max(a.y, b.y) < -margin || Math.min(a.y, b.y) > size.y + margin) continue;
      out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, paddingPx: 2 });
    }
    return out;
  }

  private openCluster(ids: string[], members: Substation[], at: L.LatLng) {
    const maxZoom = mapCfg.max_zoom ?? 12;
    const bounds = L.latLngBounds(members.map((sub) => [sub.lat, sub.lon] as [number, number]));
    const span = bounds.isValid() ? bounds.getNorthEast().distanceTo(bounds.getSouthWest()) : 0;
    if (span > 1 && this.map.getZoom() < maxZoom - 0.5) {
      this.map.fitBounds(bounds, { maxZoom, padding: [48, 48], animate: true });
      return;
    }
    const memberIds = new Set(ids);
    const alerts = this.state?.constraints.filter((c) => c.type !== "annotation" && c.substation_ids.some((id) => memberIds.has(id))) ?? [];
    const alertCounts = { critique: 0, alerte: 0, info: 0 };
    for (const alert of new Map(alerts.map((alert) => [alert.id, alert])).values()) alertCounts[alert.level]++;
    const alertSummary = Object.entries(alertCounts).filter(([, count]) => count > 0).map(([level, count]) => `${count} ${level}`).join(" · ");
    const content = document.createElement("div");
    content.innerHTML = `<h4>${members.length} équipements proches</h4>
      <p class="muted small">${alertSummary ? `${esc(alertSummary)} dans ce groupe. ` : "Aucune alerte connue. "}Choisissez un identifiant pour ouvrir sa fiche.</p>
      <div class="smart-cluster-list">${members.map((sub) => `<button type="button" data-sub-id="${esc(sub.id)}">${esc(sub.name)} · ${esc(KIND_LABELS[sub.kind] ?? sub.kind)}</button>`).join("")}</div>`;
    content.querySelectorAll<HTMLButtonElement>("button[data-sub-id]").forEach((button) => button.addEventListener("click", () => {
      const sub = members.find((candidate) => candidate.id === button.dataset.subId);
      if (sub && this.state) {
        this.map.closePopup();
        this.openSubDetails(sub);
      }
    }));
    if (this.cb.selectionInSidebar && this.cb.onCluster) {
      this.cb.onCluster(content);
      return;
    }
    L.popup({ maxWidth: 380, className: "pop pop-cluster" }).setLatLng(at).setContent(content).openOn(this.map);
  }

  private openSubDetails(sub: Substation, marker?: L.CircleMarker) {
    const state = this.state;
    if (!state) return;
    this.cb.onSub?.(sub);
    if (this.cb.selectionInSidebar) { this.map.closePopup(); return; }
    const popup = L.popup({ maxWidth: 720, className: "pop pop-wide" })
      .setLatLng([sub.lat, sub.lon])
      .setContent(this.subPopup(sub, state));
    if (marker) marker.unbindPopup().bindPopup(popup).openPopup();
    else popup.openOn(this.map);
  }

  private subPopup(s: Substation, st: NetworkState): HTMLElement {
    const div = document.createElement("div");
    const lines = existingLines(st, s.id);
    div.innerHTML = `<h4>${esc(s.name)}</h4>
      <div class="muted small">${esc(KIND_LABELS[s.kind] ?? s.kind)}${s.security ? ` · <b style="color:${SECURITY_COLORS[s.security]}">${esc(SECURITY_LABELS[s.security])}</b>` : ""}
       · ${lines.length} départ(s)${s.load_mw ? (s.weekly_load
         ? ` · charge ${mw(s.peak_load_mw, 1)} <span title="Pointe soir Q80 de la semaine, appliquée en continu à tous les jours de la semaine">(pointe soir Q80, sem. ${s.load_week})</span>`
         : ` · charge ${mw(s.served_mw, 1)} / pointe ${mw(s.peak_load_mw)}`) : ""}${s.gen_mw ? ` · production ${mw(s.gen_mw)}` : ""}</div>
      <table class="kv"><tr><td>Coordonnées source (lat, lon)</td><td>${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}<br><small class="muted">Référence CRS et précision terrain non documentées ; affichage arrondi à 5 décimales.</small></td></tr>
        <tr><td>Provenance / mise à jour</td><td>Non renseignées dans les données chargées.</td></tr>
        <tr><td>Qualité de position</td><td>${/position approximative/i.test(s.name) ? "Position explicitement signalée comme approximative" : "Non documentée par la source"}</td></tr></table>
      ${backupLine(s)}
      <div class="pop-svg">${posteSvg(s, st).svg}</div>
      ${htaBlock(s, st)}
      <h5>Contraintes du poste</h5>${constraintList(constraintsOf(st, (c) => c.substation_ids.includes(s.id)))}
      ${!s.active ? "" : (this.cb.simulating?.() ?? true)
        ? (this.cb.onToggle ? simButtons(s, this.cb.isSimulated ?? (() => false)) : "")
        : this.cb.onOpenSim ? `<div class="row"><button class="sim-link" data-open-sim title="Consigner le jeu de barres ou ouvrir un transformateur dans l'onglet Simulation. Rien n'est écrit.">Ouvrir dans Simulation</button></div>` : ""}`;
    div.querySelectorAll<HTMLButtonElement>("button[data-sim]").forEach((b) =>
      b.addEventListener("click", () => {
        this.map.closePopup();
        this.cb.onToggle?.(b.dataset.sim!);
      }),
    );
    div.querySelector("button[data-open-sim]")?.addEventListener("click", () => {
      this.map.closePopup();
      this.cb.onOpenSim?.([], { type: "sub", id: s.id });
    });
    return div;
  }

  private drawFlows(st: NetworkState) {
    for (const l of st.lines) {
      if (l.flow_mw == null || Math.abs(l.flow_mw) < 0.5) continue;
      const [a, b] = l.flow_mw >= 0 ? [l.geometry[0], l.geometry[l.geometry.length - 1]] : [l.geometry[l.geometry.length - 1], l.geometry[0]];
      // screen angle of the power direction (x = east, y = south)
      const angle = (Math.atan2(-(b[0] - a[0]), (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180)) * 180) / Math.PI;
      const pct = l.loading_pct ?? 0;
      const cls = pct >= 100 ? "hot" : pct >= 90 ? "warm" : "";
      L.marker(lineMid(l), {
        interactive: false,
        icon: L.divIcon({
          className: `flow ${cls} ${l.flow_source === "mesure" ? "measured" : "estimated"}`,
          html: `<span class="arr" style="transform:rotate(${angle.toFixed(0)}deg)">➜</span>${Math.round(Math.abs(l.flow_mw))}<small> MW</small>`,
          iconSize: undefined,
          iconAnchor: [20, 9],
        }),
      }).addTo(this.overlay);
    }
  }

  /** One marker per place (substation or line middle), grouping the constraints found there. */
  private drawConstraints(st: NetworkState, criticalOnly = false) {
    const groups = new Map<string, { at: [number, number]; cs: Constraint[] }>();
    for (const c of st.constraints) {
      if (c.type === "annotation" || (criticalOnly && c.level !== "critique") || !isAlertLevelOn(c.level)) continue;
      const sub = st.substations.find((s) => s.id === c.substation_ids[0]);
      const line = st.lines.find((l) => l.id === c.line_ids[0]);
      const key = sub ? `s:${sub.id}` : line ? `l:${line.id}` : "";
      if (!key) continue;
      const at: [number, number] = sub ? [sub.lat, sub.lon] : lineMid(line!);
      if (!groups.has(key)) groups.set(key, { at, cs: [] });
      groups.get(key)!.cs.push(c);
    }
    const rank = { critique: 0, alerte: 1, info: 2 };
    for (const [key, g] of groups) {
      g.cs.sort((a, b) => rank[a.level] - rank[b.level]);
      const top = g.cs[0];
      const onSub = key.startsWith("s:");
      const marker = L.marker(g.at, {
        icon: L.divIcon({
          className: `cmark lvl-${top.level}`,
          html: `${CONSTRAINT_ICONS[top.type] ?? "!"}${g.cs.length > 1 ? `<sup>${g.cs.length}</sup>` : ""}`,
          iconSize: [22, 22],
          iconAnchor: onSub ? [-4, 26] : [11, 11],
        }),
        zIndexOffset: 500,
      });
      const content = `<h4>${g.cs.length > 1 ? `${g.cs.length} contraintes` : esc(top.title)}</h4>${constraintList(g.cs)}`;
      if (this.cb.selectionInSidebar && this.cb.onMapResult) marker.on("click", () => this.cb.onMapResult?.(content));
      else marker.bindPopup(content, { className: "pop", minWidth: 280, maxWidth: 360 });
      marker.addTo(this.overlay);
    }
  }

  private drawNotes(st: NetworkState) {
    for (const l of st.lines) {
      if (!l.notes.length) continue;
      const content = `<h4>Annotation · ${esc(l.name)}</h4><p>${l.notes.map(esc).join("<br>")}</p>`;
      const marker = L.marker(lineMid(l), {
        icon: L.divIcon({ className: "nmark", html: "✎", iconSize: [20, 20], iconAnchor: [-6, 24] }),
      });
      if (this.cb.selectionInSidebar && this.cb.onMapResult) marker.on("click", () => this.cb.onMapResult?.(content));
      else marker.bindPopup(content, { className: "pop", maxWidth: 320 });
      marker.addTo(this.overlay);
    }
  }

  /** Popup listing what a simulated change did: constraints compared with the state before and, when known,
   *  the transits that change most (before → after, DC estimate on both sides). */
  showImpact(simId: string, opened: boolean, added: Constraint[], removed: Constraint[], flows: FlowChange[] | null = null) {
    const st = this.state;
    if (!st) return;
    const subId = simId.startsWith("BUS:") || simId.startsWith("TR:") ? simId.split(":")[1] : null;
    const sub = subId ? st.substations.find((x) => x.id === subId) : undefined;
    const closing = simId.startsWith("CLOSE:");
    const line = st.lines.find((x) => x.id === (closing ? simId.slice(6) : simId));
    const l = line ?? (sub ? { name: simLabel(simId), geometry: [[sub.lat, sub.lon]] as [number, number][] } as LineState : undefined);
    if (!l) return;
    const flowPart = flows ? `<h5>Transits avant → après <small class="muted">estimation DC</small></h5>${flowTable(flows)}` : "";
    const isolated = added.some((c) => c.type === "non_alimente")
      ? `<p class="small muted">Poste isolé : son schéma HTA (20 kV) s'affiche dans sa fiche (cliquer sur le poste).</p>` : "";
    if (closing) {   // closing a bouclage: what it relieves matters as much as what it adds
      const title = opened ? "Impact de la fermeture du bouclage" : "Bouclage rouvert";
      const [gone, back] = opened ? [removed, added] : [added, removed];
      const body = `<h4>${title}</h4><div class="muted small">${esc(l.name)} · simulation, la décision reste à l'opérateur</div>
        ${opened
          ? `${gone.length ? `<h5>${gone.length} contrainte(s) levée(s)</h5>${constraintList(gone)}` : `<p class="muted">Aucune contrainte levée.</p>`}
             ${back.length ? `<h5>${back.length} nouvelle(s) contrainte(s)</h5>${constraintList(back)}` : ""}`
          : `${gone.length ? `<h5>${gone.length} contrainte(s) de retour</h5>${constraintList(gone)}` : `<p class="muted">Aucune contrainte de retour.</p>`}`}
        ${flowPart}`;
      if (this.cb.selectionInSidebar && this.cb.onMapResult) this.cb.onMapResult(body);
      else L.popup({ className: "pop", maxWidth: 440 }).setLatLng(lineMid(l)).setContent(body).openOn(this.map);
      return;
    }
    const body = opened
      ? `<h4>Impact de l'ouverture</h4><div class="muted small">${esc(l.name)}</div>
         ${added.length ? `<h5>${added.length} nouvelle(s) contrainte(s)</h5>${constraintList(added)}` : `<p class="ok">✓ Aucune nouvelle contrainte : ouverture sans impact.</p>`}`
      : `<h4>Ligne refermée</h4><div class="muted small">${esc(l.name)}</div>
         ${removed.length ? `<h5>${removed.length} contrainte(s) levée(s)</h5>${constraintList(removed)}` : `<p class="muted">Aucune contrainte levée.</p>`}`;
    const at: [number, number] = sub ? [sub.lat, sub.lon] : lineMid(l);
    const result = body.replace("Ligne refermée", subId ? "Ouvrage refermé" : "Ligne refermée") + isolated + flowPart;
    if (this.cb.selectionInSidebar && this.cb.onMapResult) this.cb.onMapResult(result);
    else L.popup({ className: "pop", maxWidth: 440 }).setLatLng(at).setContent(result).openOn(this.map);
  }

  /** Dashed preview of a connection option (nothing is written). */
  setPreview(create: { from_id: string; to_id: string }[], dropIds: string[] = []) {
    this.preview.clearLayers();
    if (!this.state) return;
    const pos = new Map(this.state.substations.map((s) => [s.id, [s.lat, s.lon] as [number, number]]));
    for (const l of this.state.lines) {
      if (!dropIds.includes(l.id)) continue;
      L.polyline(l.geometry, { color: "#6b7280", weight: 3, dashArray: "2 8", opacity: 0.85, interactive: false }).addTo(this.preview);
    }
    for (const c of create) {
      const a = pos.get(c.from_id), b = pos.get(c.to_id);
      if (!a || !b) continue;
      L.polyline([a, b], { color: "#FE5815", weight: 4, dashArray: "8 6", opacity: 0.95, interactive: false }).addTo(this.preview);
    }
  }

  clearPreview() {
    this.preview.clearLayers();
  }

  fitCorsica() {
    // Padding is for chrome (layers, time card), not the floating dashboard: the sheet overlays the map
    // and must not pan or squeeze the network when it opens.
    this.map.fitBounds(mapCfg.bounds, { paddingTopLeft: [70, 12], paddingBottomRight: [80, 56] });
  }

  /** Bottom padding so a focused line or poste sits in the map above the overlay dashboard. */
  private focusPad() {
    const size = this.map.getSize();
    const sheet = document.getElementById("explore-sheet");
    let bottom = 80;
    if (sheet?.classList.contains("open")) {
      const mapBox = this.map.getContainer().getBoundingClientRect();
      const sheetBox = sheet.getBoundingClientRect();
      bottom = Math.max(80, Math.round(mapBox.bottom - sheetBox.top) + 16);
    }
    bottom = Math.min(bottom, Math.floor(size.y * 0.62));
    return { paddingTopLeft: [70, 70] as L.PointExpression, paddingBottomRight: [80, bottom] as L.PointExpression };
  }

  focusLine(l: LineState) {
    this.map.fitBounds(L.latLngBounds(l.geometry), { maxZoom: 10, ...this.focusPad() });
  }

  focusSub(id: string) {
    const state = this.state;
    const sub = state?.substations.find((candidate) => candidate.id === id);
    if (!state || !sub) return;
    const ll = L.latLng(sub.lat, sub.lon);
    const maxZoom = mapCfg.max_zoom ?? 12;
    const detailZoom = mapCfg.decluttering?.zoom_detail_min ?? 10.5;
    const targetZoom = Math.min(maxZoom, Math.max(this.map.getZoom(), detailZoom));
    const moved = this.map.getCenter().distanceTo(ll) > 1 || Math.abs(targetZoom - this.map.getZoom()) > 0.01;
    if (!moved) {
      this.openSubDetails(sub, this.markers.get(id));
      return;
    }
    this.map.once("moveend", () => {
      if (!this.state) return;
      this.drawSubstations(this.state);
      this.openSubDetails(sub, this.markers.get(id));
    });
    this.map.fitBounds(L.latLngBounds([ll, ll]), { maxZoom: targetZoom, animate: true, ...this.focusPad() });
  }

  /** Keep two maps on the same view (compare mode). */
  syncWith(other: NetworkMap) {
    let lock = false;
    const link = (a: L.Map, b: L.Map) =>
      a.on("move", () => {
        if (lock) return;
        lock = true;
        b.setView(a.getCenter(), a.getZoom(), { animate: false });
        lock = false;
      });
    link(this.map, other.map);
    link(other.map, this.map);
  }
}
