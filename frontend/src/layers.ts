/**
 * Map layers that the user can show or hide. The list, labels and defaults come from
 * config/app.config.json ("layers"); the user's choice is saved in the browser.
 */
import { esc } from "./format";
import type { AppConfig, Constraint, LayerKey, MapDisplayMode } from "./types";

const STORE = "htb-layers";
const DISPLAY_STORE = "htb-map-display-mode";
const ALERT_STORE = "htb-map-alert-levels";
const labels: Record<string, string> = {};
const visible: Record<string, boolean> = {};
const defaults: Record<string, boolean> = {};
const listeners: (() => void)[] = [];
const displayListeners: (() => void)[] = [];
const alertListeners: (() => void)[] = [];
const alertLevels: Record<Constraint["level"], boolean> = { critique: true, alerte: true, info: true };
let displayMode: MapDisplayMode = "intelligent";
let defaultDisplayMode: MapDisplayMode = "intelligent";
let layerPanelSequence = 0;

const isDisplayMode = (value: string | null): value is MapDisplayMode =>
  value === "intelligent" || value === "simplifie" || value === "detaille" || value === "personnalise";

export function initLayers(cfg: AppConfig) {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Record<string, boolean>;
  const configuredMode = cfg.map.decluttering?.default_display_mode ?? "intelligent";
  defaultDisplayMode = isDisplayMode(configuredMode) ? configuredMode : "intelligent";
  const savedMode = localStorage.getItem(DISPLAY_STORE);
  displayMode = isDisplayMode(savedMode) ? savedMode : defaultDisplayMode;
  const savedAlerts = JSON.parse(localStorage.getItem(ALERT_STORE) ?? "{}") as Partial<Record<Constraint["level"], boolean>>;
  alertLevels.critique = true;
  alertLevels.alerte = savedAlerts.alerte !== false;
  alertLevels.info = savedAlerts.info !== false;
  for (const [k, v] of Object.entries(cfg.layers)) {
    labels[k] = v.label;
    defaults[k] = v.visible;
    visible[k] = k in saved ? saved[k] : v.visible;
  }
}

/** Visible layers for a shareable link ("lignes,postes,…"). */
export const layersParam = () => Object.keys(labels).filter((k) => visible[k]).join(",");

/** Layers of a shared link: exactly those listed are shown (unknown keys are ignored). */
export function applyLayersParam(p: string) {
  const on = new Set(p.split(","));
  for (const k of Object.keys(labels)) visible[k] = on.has(k);
  changed();
}

/** Back to the layers of the configuration (the user's choice is forgotten). */
export function resetLayers() {
  Object.assign(visible, defaults);
  localStorage.removeItem(STORE);
  displayMode = defaultDisplayMode;
  localStorage.removeItem(DISPLAY_STORE);
  alertLevels.critique = true;
  alertLevels.alerte = true;
  alertLevels.info = true;
  localStorage.removeItem(ALERT_STORE);
  listeners.forEach((f) => f());
  displayListeners.forEach((f) => f());
  alertListeners.forEach((f) => f());
  syncPanels();
}

function changed() {
  localStorage.setItem(STORE, JSON.stringify(visible));
  listeners.forEach((f) => f());
  syncPanels();
}

function syncPanels() {
  document.querySelectorAll<HTMLInputElement>(".layers input[data-k]").forEach((i) => (i.checked = !!visible[i.dataset.k!]));
  document.querySelectorAll<HTMLSelectElement>(".layers select[data-map-display]").forEach((s) => (s.value = displayMode));
  document.querySelectorAll<HTMLInputElement>(".layers input[data-alert-level]").forEach((i) => (i.checked = !!alertLevels[i.dataset.alertLevel as Constraint["level"]]));
  syncLayerCounts(document);
}

function syncLayerCounts(root: ParentNode) {
  const total = Object.keys(labels).length;
  const active = Object.values(visible).filter(Boolean).length;
  root.querySelectorAll<HTMLElement>(".layers-count").forEach((count) => {
    count.textContent = `${active}/${total}`;
    count.setAttribute("aria-label", `${active} couche(s) active(s) sur ${total}`);
  });
}

export const isOn = (k: LayerKey) => visible[k] !== false;
export const getMapDisplayMode = () => displayMode;
export const isAlertLevelOn = (level: Constraint["level"]) => level === "critique" || alertLevels[level];

export function setMapDisplayMode(mode: MapDisplayMode) {
  if (mode === displayMode) return;
  displayMode = mode;
  localStorage.setItem(DISPLAY_STORE, mode);
  displayListeners.forEach((f) => f());
  syncPanels();
}

export function setAlertLevel(level: Constraint["level"], on: boolean) {
  if (level === "critique" || alertLevels[level] === on) return;
  alertLevels[level] = on;
  localStorage.setItem(ALERT_STORE, JSON.stringify(alertLevels));
  alertListeners.forEach((f) => f());
  syncPanels();
}

export function setLayer(k: LayerKey, on: boolean) {
  visible[k] = on;
  changed();
}

export const onLayersChange = (f: () => void) => listeners.push(f);
export const onMapDisplayChange = (f: () => void) => displayListeners.push(f);
export const onAlertFiltersChange = (f: () => void) => alertListeners.push(f);

/** Layer checkboxes and reversible adaptive display mode. */
export function layersPanel(): HTMLElement {
  const el = document.createElement("div");
  el.className = "layers";
  const bodyId = `layers-content-${++layerPanelSequence}`;
  const layerRows = Object.entries(labels)
    .map(([k, label]) => `<label class="check"><input type="checkbox" data-k="${k}" ${visible[k] ? "checked" : ""}> ${esc(label)}</label>`)
    .join("");
  el.innerHTML = `<header class="layers-head"><div><span class="layers-kicker">OPTIONS 2D</span><strong>Couches et affichage</strong></div>
      <span class="layers-context">Visibilité</span>
      <button type="button" class="layers-collapse" aria-expanded="true" aria-controls="${bodyId}" aria-label="Replier les réglages de la carte" title="Replier le panneau">‹</button>
      <span class="layers-rail-label" aria-hidden="true">2D</span></header>
    <div class="layers-content" id="${bodyId}">
    <details class="layers-section" open><summary>Mode de visualisation</summary><div class="layers-section-body">
    <label class="map-display-choice"><span>Lisibilité de la carte</span>
    <select data-map-display aria-label="Mode d'affichage de la carte">
      <option value="intelligent">Intelligent</option>
      <option value="simplifie">Simplifié</option>
      <option value="detaille">Détaillé</option>
      <option value="personnalise">Personnalisé</option>
    </select></label></div></details>
    <details class="layers-section"><summary>Filtres d'alerte</summary><div class="layers-section-body">
    <label class="check alert-filter"><input type="checkbox" data-alert-level="critique" checked disabled aria-label="Les alertes critiques restent toujours signalées"> Critiques · toujours signalées</label>
    <label class="check alert-filter"><input type="checkbox" data-alert-level="alerte" ${alertLevels.alerte ? "checked" : ""}> Alertes</label>
    <label class="check alert-filter"><input type="checkbox" data-alert-level="info" ${alertLevels.info ? "checked" : ""}> Informations</label>
    </div></details>
    <details class="layers-section"><summary>Couches du réseau <span class="layers-count">${Object.keys(labels).length}</span></summary>
      <div class="layers-section-body">${layerRows || `<p class="muted small">Aucune couche configurée.</p>`}</div></details></div>`;
  const collapse = el.querySelector<HTMLButtonElement>(".layers-collapse")!;
  collapse.addEventListener("click", () => {
    const expanded = collapse.getAttribute("aria-expanded") === "true";
    el.classList.toggle("is-collapsed", expanded);
    collapse.setAttribute("aria-expanded", String(!expanded));
    collapse.setAttribute("aria-label", expanded ? "Déplier les réglages de la carte" : "Replier les réglages de la carte");
    collapse.title = expanded ? "Afficher les réglages de la carte" : "Replier le panneau";
    collapse.textContent = expanded ? "›" : "‹";
  });
  syncLayerCounts(el);
  const mode = el.querySelector<HTMLSelectElement>("select[data-map-display]")!;
  mode.value = displayMode;
  mode.addEventListener("change", () => {
    if (isDisplayMode(mode.value)) setMapDisplayMode(mode.value);
  });
  el.querySelectorAll<HTMLInputElement>("input[data-alert-level]").forEach((input) => input.addEventListener("change", () => {
    const level = input.dataset.alertLevel as Constraint["level"];
    if (level !== "critique") setAlertLevel(level, input.checked);
  }));
  el.querySelectorAll<HTMLInputElement>("input[data-k]").forEach((i) =>
    i.addEventListener("change", () => setLayer(i.dataset.k as LayerKey, i.checked)),
  );
  return el;
}
