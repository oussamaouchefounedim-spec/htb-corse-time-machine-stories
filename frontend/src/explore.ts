import { api } from "./api";
import { layersPanel, layersParam, resetLayers } from "./layers";
import { LoadChart, isoWeek, isoYear, thursdayOfIsoWeek } from "./loadchart";
import { NetworkMap, bouclageRow, lineSimAction, simLabel } from "./mapview";
import { StrategyBoard } from "./scenarios";
import { WeekPlanPanel } from "./weekplan";
import { htaBlock, posteSvg } from "./schema";
import type { AppConfig, Constraint, DbEvent, LineState, LoopSuggestions, Meta, NetworkState, Substation } from "./types";
import {
  CONSTRAINT_ICONS, KIND_LABELS, LEVEL_COLORS, SECURITY_COLORS, SECURITY_LABELS, STATUS_COLORS, STATUS_LABELS, TECH_LABELS,
  esc, flowChanges, fromMin, human, mw, securityChip, statusChip, toMin, toast,
} from "./format";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Power arriving at a poste from the 90 kV lines (positive = the grid supplies the poste). */
function powerFromGrid(subId: string, lines: LineState[]): number | null {
  let mwIn = 0;
  let has = false;
  for (const l of lines) {
    if (l.flow_mw == null) continue;
    if (l.from_id === subId) {
      has = true;
      mwIn -= l.flow_mw;
    } else if (l.to_id === subId) {
      has = true;
      mwIn += l.flow_mw;
    }
  }
  return has ? mwIn : null;
}

/** A simulated change waiting for its new state, to show what it did. */
interface Impact {
  lineId: string;
  opened: boolean;
  before: Constraint[];
  beforeState?: NetworkState;
  beforeOut: string[];
}

/**
 * The map view, in two modes sharing one map:
 * - Explorer (read only): the reference network at a date, history and planned works; no manoeuvre;
 * - Simulation: hypotheses on top of that network (`out`: lines opened, busbars, transformers, bouclages
 *   closed), strategies, proposals. Its own date; nothing is written and the Explorer is not changed.
 */
export class Explorer {
  readonly map: NetworkMap;
  private t: number;
  /** Simulation mode (else read-only Explorer). */
  private sim = false;
  /** Date of the mode that is not shown (Explorer date while simulating, and the other way round). */
  private readT: number;
  private simT?: number;
  /** Date the views open on (dataset's default date, else now): target of "Réinitialiser la vue". */
  private readonly homeM: number;
  private pendingSelect?: { type: "line" | "sub"; id: string };
  private readonly minM: number;
  private readonly maxM: number;
  private readonly nowM: number;
  private simOut = new Set<string>();
  private state?: NetworkState;
  private selected?: { type: "line" | "sub"; id: string };
  private reqId = 0;
  private timer?: number;
  private playTimer?: number;
  private allEvents: DbEvent[] = [];
  /** Set when the user opens/closes a line: the next load shows the impact popup. */
  private pendingImpact?: Impact;
  private readonly strategies: StrategyBoard;
  /** « Prévision et optimisation du réseau » (Simulation only): shows a week's configuration as the current trial. */
  private readonly weekPlan: WeekPlanPanel;
  private readonly loadChart: LoadChart;
  /** Explorer: show the retained strategy on top of the reference network (an explicit, reversible choice). */
  private showRetained = localStorage.getItem("htb-show-retained") === "1";
  onTimeChange?: (at: string) => void;
  /** The URL follows the view: `out` only in Simulation (null = removed). */
  onUrlChange?: (changes: Record<string, string | null>) => void;
  /** Ask the app to show another tab (used by "Ouvrir dans Simulation"). */
  onModeRequest?: (mode: "explore" | "simulate") => void;
  onReset?: () => void;

  constructor(meta: Meta, initial?: string, maxScenarios = 6, ai: AppConfig["ai"] = { enabled: false, model: "", provider: "" }) {
    this.minM = toMin(meta.min);
    this.maxM = toMin(meta.max);
    this.nowM = toMin(meta.now);
    this.homeM = meta.default_at ? toMin(meta.default_at) : this.nowM;
    this.t = initial ? toMin(initial) : this.nowM;
    this.readT = this.t;
    this.map = new NetworkMap($("map"), {
      onLine: (l) => this.select("line", l.id),
      onSub: (s) => this.select("sub", s.id),
      selectionInSidebar: true,
      onCluster: (content) => this.showMapContent(content),
      onMapResult: (content) => this.showMapContent(content),
      onToggle: (id) => this.toggleLine(id),
      isSimulated: (id) => this.simulated.includes(id),
      simulating: () => this.sim,
      onOpenSim: (out, sel) => this.openInSim(out, sel),
    }, $("explore-map-tools"));
    $("explore-layers").appendChild(layersPanel());
    const toolsSidebar = $("map-tools-sidebar");
    const toolsToggle = $<HTMLButtonElement>("map-tools-sidebar-toggle");
    const sidebar = $("explore-sidebar");
    const sidebarToggle = $<HTMLButtonElement>("explore-sidebar-toggle");
    const setCollapsed = (panel: HTMLElement, toggle: HTMLButtonElement, collapsed: boolean, expandLabel: string, collapseLabel: string, side: "left" | "right" = "left") => {
      panel.classList.toggle("is-collapsed", collapsed);
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.setAttribute("aria-label", collapsed ? expandLabel : collapseLabel);
      toggle.title = collapsed ? "Afficher le panneau" : "Replier le panneau";
      toggle.textContent = collapsed ? (side === "right" ? "‹" : "›") : (side === "right" ? "›" : "‹");
    };
    if (window.matchMedia("(max-width: 1100px)").matches) {
      setCollapsed(toolsSidebar, toolsToggle, true, "Déplier les outils de carte", "Replier les outils de carte");
      setCollapsed(sidebar, sidebarToggle, true, "Déplier le panneau temps et détails", "Replier le panneau temps et détails", "right");
    }
    toolsToggle.addEventListener("click", () => {
      const collapsed = toolsSidebar.classList.toggle("is-collapsed");
      setCollapsed(toolsSidebar, toolsToggle, collapsed, "Déplier les outils de carte", "Replier les outils de carte");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(sidebar, sidebarToggle, true, "Déplier le panneau temps et détails", "Replier le panneau temps et détails", "right");
      window.setTimeout(() => { this.map.map.invalidateSize(); this.view3d?.resize(); }, 240);
    });
    sidebarToggle.addEventListener("click", () => {
      const collapsed = sidebar.classList.toggle("is-collapsed");
      setCollapsed(sidebar, sidebarToggle, collapsed, "Déplier le panneau temps et détails", "Replier le panneau temps et détails", "right");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(toolsSidebar, toolsToggle, true, "Déplier les outils de carte", "Replier les outils de carte");
      window.setTimeout(() => {
        this.map.map.invalidateSize();
        this.view3d?.resize();
        this.drawDensity();
        this.loadChart.draw();
      }, 240);
    });
    $("map-tools-sidebar").addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-map-nav]");
      if (!button) return;
      if (button.dataset.mapNav === "zoom-in") this.view3d ? this.view3d.zoomIn() : this.map.map.zoomIn();
      else if (button.dataset.mapNav === "zoom-out") this.view3d ? this.view3d.zoomOut() : this.map.map.zoomOut();
      else if (button.dataset.mapNav === "north") this.view3d?.resetOrientation();
    });
    this.loadChart = new LoadChart((week) => {
      const at = thursdayOfIsoWeek(isoYear(this.at), week);
      this.setTime(toMin(at), true);
    }, () => this.renderPostePower());
    this.strategies = new StrategyBoard($("strategies"), {
      at: () => this.at,
      simulated: () => this.simulated,
      apply: (out, at) => {
        this.map.map.closePopup();          // an impact popup would describe the previous map
        this.simOut = new Set(out);
        if (at && toMin(at) !== this.t) this.setTime(toMin(at), true);
        else this.load();
      },
      label: (id) => this.simItemLabel(id),
      locate: (lines, subs) => {
        if (this.view3d) return;                       // the 3D view highlights by itself
        if (subs.length) this.select("sub", subs[0], true);
        else if (lines.length) this.select("line", lines[0], true);
      },
    }, maxScenarios, ai);
    this.weekPlan = new WeekPlanPanel({
      at: () => this.at,
      show: (out, at) => {
        if (!this.sim) return;
        this.map.map.closePopup();
        this.strategies.detach();               // a trial on the map: no saved strategy is changed
        this.simOut = new Set(out);
        this.setTime(toMin(at), true, true);
      },
    });
    const planBtn = document.createElement("button");
    planBtn.id = "btn-weekplan";
    planBtn.className = "map-plan-btn";
    planBtn.textContent = "Prévision";
    planBtn.title = "Prévision et optimisation du réseau : semaine par semaine sur une période (jusqu'à un an), réseau de référence et meilleure configuration testée";
    planBtn.addEventListener("click", () => this.weekPlan.toggle());
    $("simulation-action-buttons").appendChild(planBtn);
    $("btn-copy").addEventListener("click", () => this.copyLink());
    $<HTMLInputElement>("show-retained").addEventListener("change", (e) => this.setShowRetained((e.target as HTMLInputElement).checked));
    $("btn-reset").addEventListener("click", () => (this.sim ? this.clearSimulation() : this.resetView()));

    const slider = $<HTMLInputElement>("t-slider");
    slider.min = String(this.minM);
    slider.max = String(this.maxM);
    slider.step = "60";
    const p = ((this.nowM - this.minM) / (this.maxM - this.minM)) * 100;
    slider.style.setProperty("--now", `${p}%`);
    $("now-mark").style.left = `${p}%`;
    $("t-min").textContent = human(meta.min, false);
    $("t-max").textContent = human(meta.max, false);

    slider.addEventListener("input", () => this.setTime(Number(slider.value)));
    $<HTMLInputElement>("t-input").addEventListener("change", (e) => {
      const v = (e.target as HTMLInputElement).value;
      if (v) this.setTime(toMin(v));
    });
    $("btn-prev").addEventListener("click", () => this.step(-1));
    $("btn-next").addEventListener("click", () => this.step(1));
    $("btn-now").addEventListener("click", () => this.setTime(this.nowM));
    $("btn-play").addEventListener("click", () => this.togglePlay());
    $("density").addEventListener("click", (e) => {
      const c = e.currentTarget as HTMLCanvasElement;
      const r = c.getBoundingClientRect();
      this.setTime(this.minM + ((e.clientX - r.left) / r.width) * (this.maxM - this.minM));
    });
    document.addEventListener("keydown", (e) => {
      if (!$("view-explore").classList.contains("active")) return;
      if ((e.target as HTMLElement).tagName === "INPUT" || (e.target as HTMLElement).tagName === "SELECT") return;
      if (e.key === "ArrowLeft") this.step(-1);
      else if (e.key === "ArrowRight") this.step(1);
      else if (e.key === " " && !this.sim) { e.preventDefault(); this.togglePlay(); }
    });
    window.addEventListener("resize", () => {
      this.drawDensity();
      this.loadChart.draw();
    });

    this.renderLegend();
    this.initSheet();
    this.refreshEvents();
    this.refreshLoad();
    this.setTime(this.t, true);
  }

  /** Bottom dashboard: slides up over the map; collapsed state is only the handle. */
  private initSheet() {
    const sheet = $("explore-sheet");
    const view = $("view-explore");
    const btn = $("sheet-toggle");
    const apply = (on: boolean, persist = false) => {
      sheet.classList.toggle("open", on);
      view.classList.toggle("sheet-open", on);
      btn.setAttribute("aria-expanded", String(on));
      if (persist) localStorage.setItem("htb-explore-sheet", on ? "open" : "closed");
      requestAnimationFrame(() => this.loadChart.draw());
    };
    btn.addEventListener("click", () => apply(!sheet.classList.contains("open"), true));
    const open = localStorage.getItem("htb-explore-sheet") !== "closed";
    requestAnimationFrame(() => {
      sheet.classList.add("ready");
      requestAnimationFrame(() => {
        apply(open);
        this.drawDensity();
      });
    });
  }

  // ---------- time ----------
  /** exact: keep the minutes (an instant of the Prévision timeline, e.g. the start of works at 08:30). */
  setTime(m: number, immediate = false, exact = false) {
    const c = Math.min(this.maxM, Math.max(this.minM, m));
    this.t = exact ? Math.round(c) : Math.round(c / 60) * 60;
    const at = fromMin(this.t);
    $<HTMLInputElement>("t-slider").value = String(this.t);
    $<HTMLInputElement>("t-input").value = at;
    const fc = this.t > this.nowM;
    const tag = $("time-tag");
    tag.textContent = fc ? "Prévisionnel" : "Historique";
    tag.className = `tag ${fc ? "forecast" : ""}`;
    this.loadChart.setWeek(isoWeek(at));
    this.onTimeChange?.(at);
    window.clearTimeout(this.timer);
    if (immediate) this.load();
    else this.timer = window.setTimeout(() => this.load(), 90);
  }

  get at() {
    return fromMin(this.t);
  }

  /** Changes simulated (Simulation mode only), shared with the Schéma view and exports. */
  get simulated(): string[] {
    return this.sim ? [...this.simOut] : (this.retainedOut ?? []);
  }

  /** Explorer only: changes of the retained strategy when « Afficher la stratégie retenue » is ticked (else null). */
  private get retainedOut(): string[] | null {
    if (this.sim || !this.showRetained) return null;
    return this.strategies.retained?.out ?? null;
  }

  get simulating() {
    return this.sim;
  }

  /** Switch between the read-only Explorer and the Simulation; each mode keeps its own date. */
  setSimMode(on: boolean) {
    if (on !== this.sim) {
      if (this.playTimer) this.togglePlay();
      if (on) {
        this.readT = this.t;
        this.t = this.simT ?? this.t;          // first time: the Explorer's date
      } else {
        this.simT = this.t;
        this.t = this.readT;
      }
      this.sim = on;
      this.map.map.closePopup();
      if (!on) this.weekPlan.close();
    }
    document.body.classList.toggle("sim-mode", on);
    $("btn-play").classList.toggle("hidden", on);
    $("strategies").classList.toggle("hidden", !on);
    $("btn-reset").setAttribute("aria-label", on ? "Tout annuler" : "Réinitialiser la vue");
    $("btn-reset").title = on ? "Vide la simulation en cours ; les stratégies enregistrées sont conservées"
      : "Date d'ouverture, couches par défaut, aucune sélection";
    this.map.map.invalidateSize();
    this.setTime(this.t, true);
  }

  /** Simulation changes from a shared link (?mode=simulate&out=…). */
  initSimulation(out: string[]) {
    this.simOut = new Set(out);
    this.strategies.detach();
  }

  /** "Ouvrir dans Simulation" from the read-only Explorer: same date, prefilled trial, nothing written. */
  private openInSim(out: string[], sel?: { type: "line" | "sub"; id: string }) {
    this.simT = this.t;
    this.simOut = new Set(out);
    this.strategies.detach();
    this.pendingSelect = sel;
    if (out.length === 1) this.pendingImpact = { lineId: out[0], opened: true, before: this.state?.constraints ?? [], beforeState: this.state, beforeOut: [] };
    this.onModeRequest?.("simulate");
  }

  /** Simulation: back to the network of the date, saved strategies kept. */
  private clearSimulation() {
    this.simOut.clear();
    this.load();
  }

  /** Explorer: opening date, layers of the configuration, nothing selected. Neither the base nor the strategies change. */
  private resetView() {
    if (this.playTimer) this.togglePlay();
    resetLayers();
    this.selected = undefined;
    this.map.setSelected(null);
    $("detail").classList.add("muted");
    $("detail").textContent = "Cliquez sur une ligne ou un poste de la carte.";
    this.map.map.closePopup();
    this.map.fitCorsica();
    this.onReset?.();
    this.setTime(this.homeM, true);
    toast("Vue réinitialisée");
  }

  /** Link to this exact view: mode, date, layers (and the simulated changes in Simulation). */
  private async copyLink() {
    const p = new URLSearchParams(location.search);
    p.set("mode", this.sim ? "simulate" : "explore");
    p.set("t", this.at);
    p.set("layers", layersParam());
    if (this.sim && this.simOut.size) p.set("out", [...this.simOut].join(","));
    else p.delete("out");
    const url = `${location.origin}${location.pathname}?${p.toString()}`;
    try {
      await navigator.clipboard.writeText(url);
      toast("Lien copié");
    } catch {
      window.prompt("Copiez ce lien :", url);
    }
  }

  /** Open or close an asset in the simulation (line id, "BUS:<poste>", "TR:<poste>:<tr>", "CLOSE:<bouclage>"), then show what changed. */
  toggleLine(id: string) {
    if (!this.sim) return this.openInSim([id]);
    const beforeOut = [...this.simOut];
    const opened = !this.simOut.has(id);
    if (opened) this.simOut.add(id);
    else this.simOut.delete(id);
    this.pendingImpact = { lineId: id, opened, before: this.state?.constraints ?? [], beforeState: this.state, beforeOut };
    this.load();
  }

  private step(dir: number) {
    this.setTime(this.t + dir * Number($<HTMLSelectElement>("step").value));
  }

  private togglePlay() {
    const btn = $("btn-play");
    if (this.playTimer) {
      window.clearInterval(this.playTimer);
      this.playTimer = undefined;
      btn.textContent = "▶ Lecture";
      return;
    }
    btn.textContent = "⏸ Pause";
    this.playTimer = window.setInterval(() => {
      if (this.t >= this.maxM) return this.togglePlay();
      this.step(1);
    }, 450);
  }

  // ---------- data ----------
  async load() {
    const id = ++this.reqId;
    try {
      const out = this.simulated;
      const s = await api.state(this.at, out);
      if (id !== this.reqId) return;
      this.state = s;
      this.onUrlChange?.({ out: this.sim && out.length ? out.join(",") : null });   // the Explorer link stays the reference
      const impact = this.pendingImpact;
      this.pendingImpact = undefined;
      this.render();
      if (this.pendingSelect) {
        const sel = this.pendingSelect;
        this.pendingSelect = undefined;
        this.select(sel.type, sel.id);
      }
      if (impact) this.showImpact(impact, s, out, id);
      this.loadLoops(id);
    } catch (e) {
      toast(`Erreur : ${(e as Error).message}`, true);
    }
  }

  /** Bouclage suggestions for the current date and simulation (not while the timeline plays: one call per step). */
  private async loadLoops(reqId: number) {
    if (this.playTimer) return $("loops-card").classList.add("hidden");
    try {
      const r = await api.loops(this.at, this.simulated);
      if (reqId === this.reqId) this.renderLoops(r);
    } catch {
      $("loops-card").classList.add("hidden");
    }
  }

  private renderLoops(r: LoopSuggestions) {
    const card = $("loops-card");
    if (!r.suggestions.length) {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    $("loops").innerHTML = `<p class="small muted">Fermer un bouclage normalement ouvert améliorerait la situation
      (production locale ${mw(r.production_mw)}). Calcul en simulation : <b>la décision reste à l'opérateur</b>.${
        this.sim ? "" : " L'Explorer est en lecture seule : l'essai se fait dans l'onglet Simulation."}</p>
      <ul class="list">${r.suggestions.map((s) => `<li class="loop-sug">
        <b>${CONSTRAINT_ICONS.bouclage} Fermer ${esc(s.name)}</b>
        <ul class="pop-details">${s.effects.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>
        ${s.watch.length ? `<div class="small warn">À surveiller : ${s.watch.map(esc).join(" · ")}</div>` : ""}
        <div class="row"><button class="primary" data-sim="${esc(s.action)}">${this.sim ? "Simuler la fermeture" : "Ouvrir dans Simulation"}</button>
          <button data-line="${esc(s.line_id)}">Localiser</button></div></li>`).join("")}</ul>`;
    card.querySelectorAll<HTMLElement>("button[data-sim]").forEach((b) => b.addEventListener("click", () =>
      this.sim ? this.toggleLine(b.dataset.sim!) : this.openInSim([b.dataset.sim!], { type: "line", id: b.dataset.sim!.slice(6) })));
    card.querySelectorAll<HTMLElement>("button[data-line]").forEach((b) => b.addEventListener("click", () => this.select("line", b.dataset.line!, true)));
  }

  /** Popup of what a simulated change did: constraints raised / lifted and transits before → after. Measured
   *  transits exist only for the real network, so both sides use the DC estimate (like for like). */
  private async showImpact(imp: Impact, s: NetworkState, out: string[], reqId: number) {
    const had = new Set(imp.before.map((c) => c.id));
    const has = new Set(s.constraints.map((c) => c.id));
    const measured = (st?: NetworkState) => !!st?.lines.some((l) => l.flow_source === "mesure");
    let flows = null;
    try {
      const [b, a] = await Promise.all([
        measured(imp.beforeState) ? api.state(this.at, imp.beforeOut, true) : Promise.resolve(imp.beforeState),
        measured(s) ? api.state(this.at, out, true) : Promise.resolve(s),
      ]);
      if (b && a) flows = flowChanges(b, a);
    } catch {
      flows = null;   // the popup still lists the constraints
    }
    if (reqId !== this.reqId) return;
    this.map.showImpact(imp.lineId, imp.opened, s.constraints.filter((c) => !had.has(c.id)), imp.before.filter((c) => !has.has(c.id)), flows);
  }

  async refreshEvents() {
    this.allEvents = await api.events();
    this.drawDensity();
  }

  async refreshLoad() {
    try {
      this.loadChart.setData(await api.loadSeries());
      this.loadChart.setWeek(isoWeek(this.at));
    } catch {
      $("load-card").classList.add("hidden");
    }
  }

  private render() {
    const s = this.state!;
    this.map.render(s);
    this.renderKpis(s);
    this.renderAlerts(s);
    this.renderCritical(s);
    this.renderSimBanner();
    if (this.sim) this.strategies.render();
    if (this.selected) this.renderDetail();
    this.view3d?.update(s);
    this.renderPostePower();
  }

  // ---------- 3D relief ----------
  private view3d?: import("./view3d").Relief3D;
  private reliefCfg?: AppConfig;
  private opening3d = false;

  /** Adds the « 3D relief » button; the 3D engine is loaded only when the user requests it. */
  enable3D(cfg: AppConfig) {
    if (!cfg.relief?.enabled) return;
    this.reliefCfg = cfg;
    const btn = document.createElement("button");
    btn.id = "btn-3d";
    btn.className = "map-3d-btn";
    btn.title = "Afficher le réseau 3D sur le relief";
    btn.textContent = "3D relief";
    btn.addEventListener("click", () => this.toggle3D());
    $("map-mode-actions").appendChild(btn);
  }

  private async toggle3D() {
    if (this.opening3d) return;
    const wrap = $("map").parentElement!;
    const btn = $("btn-3d");
    if (this.view3d) {
      this.view3d.destroy();
      this.view3d = undefined;
      $("map3d")?.remove();
      wrap.classList.remove("in-3d");
      $("map-tools-sidebar").classList.remove("is-3d");
      $("explore-3d-controls").classList.add("hidden");
      $("explore-2d-controls").classList.remove("hidden");
      $("map-tools-sidebar").querySelector<HTMLButtonElement>('[data-map-nav="north"]')?.classList.add("hidden");
      btn.textContent = "3D relief";
      btn.setAttribute("aria-label", "Afficher la vue 3D");
      this.map.map.invalidateSize();
      return;
    }
    this.opening3d = true;
    btn.textContent = "Chargement 3D…";
    const host = document.createElement("div");
    host.id = "map3d";
    host.className = "map3d";
    try {
      const { Relief3D } = await import("./view3d");
      wrap.appendChild(host);
      wrap.classList.add("in-3d");
      $("map-tools-sidebar").classList.add("is-3d");
      this.view3d = new Relief3D(host, this.reliefCfg!, {
        onSub: (id) => this.select("sub", id),
        onLine: (id) => this.select("line", id),
        selectionInSidebar: true,
        simulated: () => this.simulated,
        study: () => this.study(),
      }, $("explore-3d-controls"));
      $("explore-2d-controls").classList.add("hidden");
      $("explore-3d-controls").classList.remove("hidden");
      $("map-tools-sidebar").querySelector<HTMLButtonElement>('[data-map-nav="north"]')?.classList.remove("hidden");
      btn.textContent = "← Carte 2D";
      btn.setAttribute("aria-label", "Revenir à la carte 2D");
      this.view3d.resize();
      if (this.state) this.view3d.update(this.state);
    } catch (e) {
      host.remove();
      wrap.classList.remove("in-3d");
      $("map-tools-sidebar").classList.remove("is-3d");
      $("explore-3d-controls").classList.add("hidden");
      $("explore-2d-controls").classList.remove("hidden");
      $("map-tools-sidebar").querySelector<HTMLButtonElement>('[data-map-nav="north"]')?.classList.add("hidden");
      btn.textContent = "3D relief";
      btn.setAttribute("aria-label", "Afficher la vue 3D");
      toast(`Vue 3D indisponible : ${String(e)}`, true);
    } finally {
      this.opening3d = false;
    }
  }

  /** The study the Contre-expertise reviews: in Simulation the trial on screen (named after the selected strategy
   * when it is the same set of changes), in the Explorer the selected or retained strategy; null = none. */
  study(): { name: string; out: string[]; at: string; origin: string } | null {
    const cur = this.strategies.current;
    if (this.sim) {
      const out = this.simulated;
      const same = cur && cur.out.length === out.length && cur.out.every((x) => out.includes(x));
      return { name: same ? cur!.name : "Essai en cours (Simulation)", out, at: this.at, origin: same ? "stratégie sélectionnée" : "simulation affichée" };
    }
    return cur ? { name: cur.name, out: cur.out, at: cur.at, origin: cur.id === this.strategies.retained?.id ? "stratégie retenue" : "stratégie sélectionnée" } : null;
  }

  // ---------- panels ----------
  private renderKpis(s: NetworkState) {
    const k = s.analysis.kpis;
    const robColor = k.robustesse >= 85 ? "#88D910" : k.robustesse >= 70 ? "#ffb000" : "#ff4d4d";
    const card = (label: string, value: string, sub = "", color = "") =>
      `<div class="kpi"><div class="kpi-v" ${color ? `style="color:${color}"` : ""}>${value}</div><div class="kpi-l">${label}</div>${
        sub ? `<div class="kpi-s">${sub}</div>` : ""}</div>`;
    $("kpis").innerHTML = [
      card("Robustesse N-1", `${k.robustesse}%`, `${k.postes_securises}/${k.postes} postes sécurisés`, robColor),
      card("Lignes en service", `${k.lines_in_service}/${k.lines_existing}`, `${k.lines_out} hors service · ${k.km_out} km`),
      card("Postes non alimentés", String(k.postes_non_alimentes), `${k.postes_fragiles} en N-1 non garanti`,
        k.postes_non_alimentes ? "#ff4d4d" : "#88D910"),
      card("Consommation", `${Math.round(k.load_mw)} MW`, k.shed_mw ? `${k.shed_mw} MW non desservis` : "entièrement desservie",
        k.shed_mw ? "#ff4d4d" : ""),
      card("Surcharges", String(k.overloads), `transits ${k.measured_transits ? "mesurés (base transits)" : "estimés (calcul DC)"}`,
        k.overloads ? "#ff4d4d" : "#88D910"),
      s.substations.some((x) => x.kind === "interconnexion")
        ? card("Import disponible", `${k.import_mw} MW`, "interconnexions", k.import_mw ? "" : "#ffb000")
        : card("Production disponible", `${k.local_mw} MW`, "sources en service (pas d'interconnexion dans ce jeu)"),
    ].join("");
  }

  private renderAlerts(s: NetworkState) {
    const el = $("alerts");
    const list = s.constraints;
    $("alerts-count").textContent = list.length ? `${list.length} · cliquer pour localiser` : "";
    if (!list.length) {
      el.innerHTML = `<li class="ok">✓ Aucune contrainte sur le réseau</li>`;
      return;
    }
    el.innerHTML = list
      .map((c, i) => `<li class="al-${c.level}" data-i="${i}"><span class="dot" style="background:${LEVEL_COLORS[c.level]}"></span>
        <span><b>${CONSTRAINT_ICONS[c.type] ?? ""} ${esc(c.title)}</b><br><small>${esc(c.message)}${
          c.details?.length ? `<ul class="pop-details">${c.details.slice(0, 4).map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}</small></span></li>`)
      .join("");
    el.querySelectorAll<HTMLElement>("li[data-i]").forEach((li) =>
      li.addEventListener("click", () => {
        const c = list[Number(li.dataset.i)];
        if (c.substation_ids[0]) this.select("sub", c.substation_ids[0], true);
        else if (c.line_ids[0]) this.select("line", c.line_ids[0], true);
      }),
    );
  }

  /** Consommation and power supplied / injected for the selected poste (from its load and line flows). */
  private renderPostePower() {
    const nameEl = $("poste-power-name");
    const el = $("poste-power");
    const s = this.state;
    const id = this.selected?.type === "sub" ? this.selected.id : this.loadChart.substationId;
    const sub = id && s ? s.substations.find((x) => x.id === id) : undefined;
    if (!s || !sub) {
      nameEl.textContent = "";
      el.innerHTML = `<li class="muted">Sélectionnez un poste sur la carte.</li>`;
      return;
    }
    const conso = sub.load_mw ?? 0;
    const fromGrid = powerFromGrid(sub.id, s.lines);
    const injects = (sub.gen_mw ?? 0) > 0.05;
    const fourni = injects ? sub.gen_mw : (fromGrid != null ? Math.max(0, fromGrid) : sub.served_mw);
    const fourniHint = injects ? "injecté sur le réseau 90 kV" : "fourni par le réseau 90 kV";
    nameEl.textContent = sub.name;
    el.innerHTML = `
      <li><span><b>Consommation</b><br><small>${mw(conso, 1)} · demande du poste à cet instant</small></span></li>
      <li><span><b>Fourni</b><br><small>${mw(fourni, 1)} · ${fourniHint}</small></span></li>`;
  }

  private renderCritical(s: NetworkState) {
    const names = new Map(s.substations.map((x) => [x.id, x.name]));
    const el = $("critical");
    if (!s.analysis.critical_lines.length) {
      el.innerHTML = `<li class="ok">✓ Aucune ligne dont la perte isolerait un poste</li>`;
      return;
    }
    el.innerHTML = s.analysis.critical_lines
      .map((c) => `<li data-id="${c.line_id}"><b>${esc(c.name)}</b><br><small class="muted">isolerait : ${
        c.impacted.map((i) => esc(names.get(i) ?? i)).join(", ")}</small></li>`)
      .join("");
    el.querySelectorAll<HTMLElement>("li[data-id]").forEach((li) =>
      li.addEventListener("click", () => this.select("line", li.dataset.id!, true)),
    );
  }

  /** Simulation: always visible, it says that nothing is written. */
  private setShowRetained(on: boolean) {
    this.showRetained = on;
    localStorage.setItem("htb-show-retained", on ? "1" : "0");
    this.load();
  }

  /** Explorer checkbox and banner of the retained strategy. */
  private renderRetained(b: HTMLElement) {
    const r = this.strategies.retained;
    const box = $<HTMLInputElement>("show-retained");
    box.checked = this.showRetained && !!r;
    box.disabled = !r;
    $("retained-label").textContent = r ? `Afficher la stratégie retenue « ${r.name} »` : "Afficher la stratégie retenue (aucune retenue)";
    $("retained-wrap").title = r ? "Applique ses manœuvres à la carte de l'Explorer, à la date affichée. Le réseau réel et la base ne changent pas."
      : "Retenez d'abord une stratégie dans l'onglet Simulation.";
    const out = this.retainedOut;
    if (!out || !r) return b.classList.add("hidden");
    b.classList.remove("hidden");
    b.classList.add("retained");
    const items = out.map((id) => esc(this.simItemLabel(id)));
    b.innerHTML = `<span class="sim-title" title="Hypothèse : ce n'est pas le réseau réel">📌 Stratégie retenue affichée : « ${esc(r.name)} »</span>
      <span class="sim-items">${items.length ? items.join(" · ") : "aucune manœuvre"}</span>
      <button id="retained-hide">Masquer</button>`;
    $("retained-hide").addEventListener("click", () => this.setShowRetained(false));
  }

  private renderSimBanner() {
    const b = $("sim-banner");
    if (!this.sim) {
      this.renderRetained(b);
      $("simulation-bottom-actions").classList.toggle("has-content", !b.classList.contains("hidden"));
      return;
    }
    $("simulation-bottom-actions").classList.add("has-content");
    b.classList.remove("hidden", "retained");
    const items = [...this.simOut].map((id) => esc(this.simItemLabel(id)));
    b.innerHTML = `<span class="sim-title" title="Le réseau de l'Explorer et la base ne sont pas modifiés">Simulation · hypothèse</span>
      ${items.length ? `<span class="sim-items">${items.length} ouvrage(s) modifié(s) : ${items.slice(0, 3).join(" · ")}${items.length > 3 ? " …" : ""}</span>
      <button id="sim-reset">Tout annuler</button>` : `<span class="sim-items">Cliquez sur une ligne ou un poste pour l'ouvrir.</span>`}`;
    $("sim-reset")?.addEventListener("click", () => this.clearSimulation());
  }

  /** Readable name of a simulated change (line name, "… fermé", busbar, transformer). */
  private simItemLabel(id: string): string {
    const name = (lid: string) => this.state?.lines.find((l) => l.id === lid)?.name;
    return id.startsWith("CLOSE:") ? `${name(id.slice(6)) ?? id.slice(6)} fermé` : name(id) ?? simLabel(id);
  }

  select(type: "line" | "sub", id: string, focus = false) {
    this.selected = { type, id };
    this.map.setSelected(type === "line" ? id : null);
    this.loadChart.followSubstation(type === "sub" ? id : null);
    this.renderDetail();
    this.renderPostePower();
    if (focus && this.state) {
      if (type === "line") {
        const l = this.state.lines.find((x) => x.id === id);
        if (l) this.map.focusLine(l);
      } else this.map.focusSub(id);
    }
  }

  private showMapContent(content: HTMLElement | string) {
    this.selected = undefined;
    this.map.setSelected(null);
    const el = $("detail");
    el.classList.remove("muted");
    if (typeof content === "string") el.innerHTML = content;
    else el.replaceChildren(content);
  }

  private renderDetail() {
    const s = this.state;
    if (!s || !this.selected) return;
    const el = $("detail");
    el.classList.remove("muted");
    if (this.selected.type === "line") {
      const l = s.lines.find((x) => x.id === this.selected!.id);
      if (l) this.renderLineDetail(el, l, s);
    } else {
      const sub = s.substations.find((x) => x.id === this.selected!.id);
      if (sub) this.renderSubDetail(el, sub, s);
    }
  }

  private renderLineDetail(el: HTMLElement, l: LineState, s: NetworkState) {
    const names = new Map(s.substations.map((x) => [x.id, x.name]));
    const crit = s.analysis.critical_lines.find((c) => c.line_id === l.id);
    const action = lineSimAction(l, (id) => this.sim && this.simOut.has(id));
    el.innerHTML = `
      <h4>${esc(l.name)}</h4>
      <div>${statusChip(l.status)}${l.sim_closed ? " <b>bouclage fermé (simulation)</b>" : ""} <code>${esc(l.id)}</code></div>
      <table class="kv">
        ${bouclageRow(l)}
        <tr><td>Tension</td><td>${l.voltage_kv} kV · ${TECH_LABELS[l.tech] ?? l.tech}</td></tr>
        <tr><td>Longueur (est.)</td><td>${l.length_km} km</td></tr>
        <tr><td>Capacité (indic.)</td><td>${l.capacity_mw} MW${l.status === "degrade" ? ` · <b>limitée à ${l.limit_pct} %</b> (${mw(l.usable_mw)})` : ""}</td></tr>
        ${l.flow_mw != null ? `<tr><td>Transit</td><td>${mw(Math.abs(l.flow_mw))} · ${l.loading_pct ?? "—"} % <span class="muted">(${l.flow_source === "mesure" ? "mesuré, base transits" : "estimé, calcul DC"})</span></td></tr>` : ""}
        ${l.notes.length ? `<tr><td>Annotations</td><td>✎ ${l.notes.map(esc).join("<br>✎ ")}</td></tr>` : ""}
        <tr><td>Extrémités</td><td>${esc(names.get(l.from_id))} ↔ ${esc(names.get(l.to_id))}</td></tr>
        ${l.commissioned_at ? `<tr><td>Mise en service</td><td>${human(l.commissioned_at, false)}</td></tr>` : ""}
        ${l.decommissioned_at ? `<tr><td>Retrait</td><td>${human(l.decommissioned_at, false)}</td></tr>` : ""}
        ${l.event ? `<tr><td>Motif</td><td>${esc(l.event.cause)}</td></tr>
          <tr><td>Période</td><td>${human(l.event.start_ts)} → ${human(l.event.end_ts)}${l.event.regime === "journalier" ? " <i>(journalier)</i>" : ""}</td></tr>
          <tr><td>Source</td><td>${l.event.source === "historique" ? "Base historique" : `Programme travaux ${esc(l.event.work_ref ?? "")}`}</td></tr>` : ""}
      </table>
      ${crit ? `<p class="warn">⚠ Ligne critique : sa perte couperait ${crit.impacted.map((i) => esc(names.get(i))).join(", ")}.</p>` : ""}
      <div class="row">
        ${action ? (this.sim ? `<button id="d-sim" class="${action.active ? "" : "primary"}">${action.label}</button>`
          : `<button id="d-sim" class="sim-link" title="Préremplit un essai dans l'onglet Simulation. Rien n'est écrit.">Ouvrir dans Simulation</button>`) : ""}
        <button id="d-zoom">Centrer</button>
      </div>
      <h5>Historique &amp; programme de la ligne</h5>
      <div id="d-events" class="events muted">Chargement…</div>`;
    if (action) $("d-sim").addEventListener("click", () => (this.sim ? this.toggleLine(action.id) : this.openInSim([action.id], { type: "line", id: l.id })));
    $("d-zoom").addEventListener("click", () => this.map.focusLine(l));
    api.lineEvents(l.id).then((evs) => this.renderLineEvents(evs));
  }

  private renderLineEvents(evs: DbEvent[]) {
    const box = document.getElementById("d-events");
    if (!box) return;
    if (!evs.length) {
      box.textContent = "Aucun événement enregistré.";
      return;
    }
    // show the 12 events closest to the selected time
    const sorted = [...evs].sort((a, b) => Math.abs(toMin(a.start_ts) - this.t) - Math.abs(toMin(b.start_ts) - this.t)).slice(0, 12);
    sorted.sort((a, b) => a.start_ts.localeCompare(b.start_ts));
    box.classList.remove("muted");
    box.innerHTML = `<small class="muted">${evs.length} événements au total · cliquer pour s'y rendre</small>` + sorted
      .map((e) => `<div class="ev ${e.source}" data-t="${e.start_ts}">
          <span class="dot" style="background:${STATUS_COLORS[e.status as keyof typeof STATUS_COLORS] ?? "#888"}"></span>
          <span>${human(e.start_ts)}</span><span class="muted">${esc(e.cause)}${e.source === "previsionnel" ? " · prévu" : ""}</span></div>`)
      .join("");
    box.querySelectorAll<HTMLElement>(".ev").forEach((d) =>
      d.addEventListener("click", () => this.setTime(toMin(d.dataset.t!) + 60)),
    );
  }

  private renderSubDetail(el: HTMLElement, sub: Substation, s: NetworkState) {
    const lines = s.lines.filter((l) => (l.from_id === sub.id || l.to_id === sub.id) && l.status !== "projet" && l.status !== "deposee");
    el.innerHTML = `
      <h4>${esc(sub.name)}</h4>
      <div>${sub.kind === "poste" ? securityChip(sub.security) : `<span class="muted">${KIND_LABELS[sub.kind]}</span>`}</div>
      <table class="kv">
        <tr><td>Type</td><td>${KIND_LABELS[sub.kind] ?? sub.kind}</td></tr>
        ${sub.kind === "poste" ? `<tr><td>Chemins d'alimentation</td><td><b>${sub.paths ?? 0}</b> chemin(s) indépendant(s) vers une source</td></tr>` : ""}
        ${sub.source_mw ? `<tr><td>Puissance (indic.)</td><td>${sub.source_mw} MW ${sub.is_source ? "" : "<i>(indisponible à cette date)</i>"}</td></tr>` : ""}
        ${sub.source_from ? `<tr><td>Production à partir du</td><td>${human(sub.source_from, false)}</td></tr>` : ""}
        ${sub.source_until ? `<tr><td>Arrêt prévu</td><td>${human(sub.source_until, false)}</td></tr>` : ""}
        ${sub.load_mw ? `<tr><td>Charge</td><td>${mw(sub.served_mw, 1)} desservis / ${mw(sub.load_mw, 1)} demandés${sub.weekly_load
          ? `<br><small class="muted">pointe soir Q80 de la semaine ${sub.load_week}, appliquée en continu toute la semaine</small>`
          : ` · pointe ${mw(sub.peak_load_mw)}`}</td></tr>` : ""}
        ${sub.transformers?.length ? `<tr><td>Transformateurs</td><td>${sub.transformers.map((t) => `${esc(t.name)} ${esc(t.kv)} ${t.mva} MVA`).join("<br>")}</td></tr>` : ""}
      </table>
      ${sub.backup_mw != null && sub.peak_load_mw ? `<p class="small ${sub.peak_load_mw - sub.backup_mw >= 0.5 ? "warn" : "ok"}">⛑ Reprise HTA (20 kV)${
        sub.backup?.hta_from?.length ? ` depuis ${sub.backup.hta_from.map(esc).join(", ")}` : ""} si le poste est coupé :
        ${mw(sub.peak_load_mw, 1)} à reprendre, ${mw(sub.backup_mw, 1)} reprenables (${sub.season === "hiver" ? "hiver" : "été"})</p>` : ""}
      <h5>Schéma unifilaire</h5>
      <div class="pop-svg">${posteSvg(sub, s).svg}</div>
      ${htaBlock(sub, s)}
      ${!sub.active ? "" : this.sim ? `<div class="row">
        <button data-sim="BUS:${esc(sub.id)}" class="${this.simOut.has(`BUS:${sub.id}`) ? "" : "primary"}">${
          this.simOut.has(`BUS:${sub.id}`) ? "↺ Refermer le jeu de barres" : "Consigner le jeu de barres 90 kV"}</button>
        ${sub.transformers.map((t) => `<button data-sim="TR:${esc(sub.id)}:${esc(t.id)}">${
          this.simOut.has(`TR:${sub.id}:${t.id}`) ? `↺ Refermer ${esc(t.name)}` : `Ouvrir ${esc(t.name)}`}</button>`).join("")}
      </div>` : `<div class="row"><button id="d-open-sim" class="sim-link" title="Consigner le jeu de barres ou ouvrir un transformateur dans l'onglet Simulation. Rien n'est écrit.">Ouvrir dans Simulation</button></div>`}
      <h5>Lignes raccordées</h5>
      <div class="events">${lines.map((l) => `<div class="ev" data-id="${l.id}"><span class="dot" style="background:${STATUS_COLORS[l.status]}"></span>
        <span>${esc(l.name)}</span><span class="muted">${STATUS_LABELS[l.status]}</span></div>`).join("") || "—"}</div>`;
    el.querySelectorAll<HTMLElement>(".ev[data-id]").forEach((d) => d.addEventListener("click", () => this.select("line", d.dataset.id!, true)));
    el.querySelectorAll<HTMLElement>("button[data-sim]").forEach((b) => b.addEventListener("click", () => this.toggleLine(b.dataset.sim!)));
    document.getElementById("d-open-sim")?.addEventListener("click", () => this.openInSim([], { type: "sub", id: sub.id }));
  }

  private renderLegend() {
    const lineItem = (c: string, label: string, dash = "") =>
      `<div><svg width="28" height="8"><line x1="0" y1="4" x2="28" y2="4" stroke="${c}" stroke-width="3" stroke-dasharray="${dash}"/></svg>${esc(label)}</div>`;
    const dot = (c: string, label: string) => `<div><span class="ldot" style="background:${c}"></span>${esc(label)}</div>`;
    const legend = $("legend");
    legend.innerHTML = `
      <button class="legend-toggle" id="legend-toggle" title="Afficher / masquer la légende"></button>
      <div class="legend-body">
      <b>Lignes</b>
      ${lineItem(STATUS_COLORS.en_service, STATUS_LABELS.en_service)}
      ${lineItem("#4d8dff", "Interconnexion", "6 4")}
      ${lineItem(STATUS_COLORS.degrade, STATUS_LABELS.degrade, "10 3")}
      ${lineItem(STATUS_COLORS.consignee, STATUS_LABELS.consignee, "6 4")}
      ${lineItem(STATUS_COLORS.defaut, STATUS_LABELS.defaut)}
      ${lineItem(STATUS_COLORS.projet, STATUS_LABELS.projet, "2 5")}
      ${lineItem(STATUS_COLORS.simulee, STATUS_LABELS.simulee, "3 4")}
      ${lineItem("#fde04788", "Halo : ligne critique")}
      <b>Postes</b>
      ${dot(SECURITY_COLORS.securise, SECURITY_LABELS.securise)}
      ${dot(SECURITY_COLORS.n1_fragile, SECURITY_LABELS.n1_fragile)}
      ${dot(SECURITY_COLORS.non_alimente, SECURITY_LABELS.non_alimente)}
      ${dot("#00b5e2", "Centrale (source)")}
      <b>Marqueurs</b>
      <div><span class="lic" style="background:${LEVEL_COLORS.critique}">!</span>Contrainte critique</div>
      <div><span class="lic" style="background:${LEVEL_COLORS.alerte}">!</span>Alerte</div>
      <div><span class="lic" style="background:${LEVEL_COLORS.info}">i</span>Information</div>
      <div><span class="lic note">✎</span>Annotation</div>
      ${lineItem("#ffb000", "Reprise HTA (20 kV)", "2 5")}
      ${lineItem(STATUS_COLORS.ouverte, "Bouclage ouvert (exploitation normale)", "1 6")}
      </div>`;
    // folded or not: the user's last choice, else folded on small screens (it would hide the popups)
    const saved = localStorage.getItem("htb-legend");
    const setOpen = (open: boolean) => {
      legend.classList.toggle("collapsed", !open);
      $("legend-toggle").textContent = open ? "Légende ▾" : "Légende ▸";
      $("legend-toggle").setAttribute("aria-expanded", String(open));
    };
    setOpen(saved ? saved === "open" : false);
    $("legend-toggle").addEventListener("click", () => {
      const open = legend.classList.contains("collapsed");
      setOpen(open);
      localStorage.setItem("htb-legend", open ? "open" : "closed");
    });
  }

  /** Activity strip above the slider: number of unavailable lines per week. */
  drawDensity() {
    const c = $<HTMLCanvasElement>("density");
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = 46;
    if (!w) return;
    c.width = w * dpr;
    c.height = h * dpr;
    const ctx = c.getContext("2d")!;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const span = this.maxM - this.minM;
    const nb = Math.max(20, Math.floor(w / 3));
    const bins = new Array(nb).fill(0);
    const binsF = new Array(nb).fill(0);
    for (const e of this.allEvents) {
      const a = Math.max(0, Math.floor(((toMin(e.start_ts) - this.minM) / span) * nb));
      const b = Math.min(nb - 1, Math.floor(((toMin(e.end_ts) - this.minM) / span) * nb));
      for (let i = a; i <= b && i < a + 60; i++) (e.source === "previsionnel" ? binsF : bins)[i] += e.status === "defaut" ? 2 : 1;
    }
    const max = Math.max(1, ...bins.map((v, i) => v + binsF[i]));
    const bw = w / nb;
    for (let i = 0; i < nb; i++) {
      const hh = (bins[i] / max) * (h - 4);
      const hf = (binsF[i] / max) * (h - 4);
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--history").trim() || "#1057C8";
      ctx.fillRect(i * bw, h - hh, Math.max(1, bw - 0.5), hh);
      ctx.fillStyle = "#FE5815";
      ctx.fillRect(i * bw, h - hh - hf, Math.max(1, bw - 0.5), hf);
    }
    const nx = ((this.nowM - this.minM) / span) * w;
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e2e8f0";
    ctx.fillRect(nx, 0, 1.5, h);
  }
}
