/**
 * Admin dashboard: dated topology edits. Simulation never writes substations / lines.
 */
import { api } from "./api";
import { KIND_LABELS, SECURITY_LABELS, STATUS_LABELS, TECH_LABELS, esc, fromMin, toMin, toast } from "./format";
import { NetworkMap } from "./mapview";
import type { AppConfig, ConnectionOption, HistoryState, LineState, Meta, NetworkState, Substation } from "./types";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const KINDS: { kind: Substation["kind"]; hint: string }[] = [
  { kind: "poste", hint: "Charge HTA, N-1 calculé" },
  { kind: "centrale", hint: "Parc de production thermique" },
  { kind: "hydro", hint: "Parc de production hydraulique" },
  { kind: "interconnexion", hint: "Import 150 / 200 kV" },
];

export class Dashboard {
  /** Created on first Dashboard visit so Explorer does not download a second OSM tile set. */
  private mapInst?: NetworkMap;
  private state?: NetworkState;
  private t: number;
  private pending?: { lat: number; lon: number };
  private placingSub = false;
  private linkingFrom?: Substation;
  private options: ConnectionOption[] = [];
  private proposeId?: string;
  private modal?: HTMLElement;
  private selected?: { type: "sub" | "line"; id: string };
  role: "admin" | null = null;
  onRoleChange?: (role: "admin" | null) => void;

  constructor(meta: Meta, private readonly cfg: AppConfig) {
    this.t = toMin(meta.now);
    const sidebar = $("dash-sidebar");
    const sidebarToggle = $<HTMLButtonElement>("dash-sidebar-toggle");
    const mapSidebar = $("dash-map-sidebar");
    const mapSidebarToggle = $<HTMLButtonElement>("dash-map-sidebar-toggle");
    const setCollapsed = (panel: HTMLElement, toggle: HTMLButtonElement, collapsed: boolean, expandLabel: string, collapseLabel: string, side: "left" | "right" = "left") => {
      panel.classList.toggle("is-collapsed", collapsed);
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.setAttribute("aria-label", collapsed ? expandLabel : collapseLabel);
      toggle.title = collapsed ? "Afficher le panneau" : "Replier le panneau";
      toggle.textContent = collapsed ? (side === "right" ? "‹" : "›") : (side === "right" ? "›" : "‹");
    };
    if (window.matchMedia("(max-width: 1100px)").matches) {
      setCollapsed(mapSidebar, mapSidebarToggle, true, "Déplier les outils de carte", "Replier les outils de carte");
      setCollapsed(sidebar, sidebarToggle, true, "Déplier l'administration", "Replier l'administration", "right");
    }
    mapSidebarToggle.addEventListener("click", () => {
      const collapsed = mapSidebar.classList.toggle("is-collapsed");
      setCollapsed(mapSidebar, mapSidebarToggle, collapsed, "Déplier les outils de carte", "Replier les outils de carte");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(sidebar, sidebarToggle, true, "Déplier l'administration", "Replier l'administration", "right");
      window.setTimeout(() => this.mapInst?.map.invalidateSize(), 240);
    });
    sidebarToggle.addEventListener("click", () => {
      const collapsed = sidebar.classList.toggle("is-collapsed");
      setCollapsed(sidebar, sidebarToggle, collapsed, "Déplier l'administration", "Replier l'administration", "right");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(mapSidebar, mapSidebarToggle, true, "Déplier les outils de carte", "Replier les outils de carte");
      window.setTimeout(() => this.mapInst?.map.invalidateSize(), 240);
    });
    $("dash-map-nav").addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-map-nav]");
      if (!button) return;
      const map = this.ensureMap().map;
      if (button.dataset.mapNav === "zoom-in") map.zoomIn();
      else if (button.dataset.mapNav === "zoom-out") map.zoomOut();
    });
    $<HTMLInputElement>("dash-at").value = fromMin(this.t);
    $<HTMLInputElement>("dash-at").addEventListener("change", (ev) => {
      const v = (ev.target as HTMLInputElement).value;
      if (v) {
        this.t = toMin(v);
        this.load();
      }
    });
    $("dash-login-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.login();
    });
    $("dash-login-close")?.addEventListener("click", () => this.closeLogin());
    $("dash-login-open")?.addEventListener("click", () => this.openLogin());
    $("dash-login")?.addEventListener("click", (ev) => {
      if (ev.target === $("dash-login")) this.closeLogin();
    });
    $("dash-logout")?.addEventListener("click", () => this.logout());
    $("dash-undo")?.addEventListener("click", () => this.undo());
    $("dash-redo")?.addEventListener("click", () => this.redo());
    document.addEventListener("keydown", (e) => this.onHistoryKey(e));
    this.bindFiche($("dash-detail"));
    this.bindFiche($("dash-sub-panel"));
    $("dash-add-sub")?.addEventListener("click", () => this.startPostePlacement());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.placingSub) this.cancelPostePlacement();
    });
    const epoch = $("dash-epoch");
    const epochToggle = $<HTMLButtonElement>("dash-bottom-toggle");
    epochToggle.addEventListener("click", () => {
      const open = epoch.classList.toggle("hidden");
      epochToggle.setAttribute("aria-expanded", String(!open));
      window.setTimeout(() => this.mapInst?.map.invalidateSize(), 240);
    });
    $("dash-epoch-close")?.addEventListener("click", () => {
      epoch.classList.add("hidden");
      epochToggle.setAttribute("aria-expanded", "false");
      window.setTimeout(() => this.mapInst?.map.invalidateSize(), 240);
    });
  }

  /** Same click / change / submit handling for the sidebar fiche and the map poste panel. */
  private bindFiche(root: HTMLElement) {
    root.addEventListener("click", (ev) => this.onDetailClick(ev.target as HTMLElement));
    root.addEventListener("change", (ev) => {
      const el = ev.target as HTMLElement;
      const form = el.closest<HTMLFormElement>("form[data-form=line]");
      if (form && el instanceof HTMLSelectElement && el.name === "to_id") this.onDestChange(form);
    });
    root.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const form = ev.target as HTMLFormElement;
      if (form.dataset.form === "edit-sub") this.submitEditPoste(form);
      else if (form.dataset.form === "line") this.submitLine(form);
      else if (form.dataset.form === "edit-line") this.submitEditLine(form);
    });
  }

  private subPanel(): HTMLElement {
    return $("dash-sub-panel");
  }

  private hideSubPanel() {
    const p = this.subPanel();
    p.classList.add("hidden");
    p.innerHTML = "";
  }

  get at(): string {
    return fromMin(this.t);
  }

  private fitted = false;

  /** Leaflet needs a visible container; tiles are fetched only from this call. */
  private ensureMap(): NetworkMap {
    if (this.mapInst) return this.mapInst;
    const map = new NetworkMap($("dash-map"), {
      onLine: (l) => this.selectLine(l),
      onSub: (s) => this.onSubClick(s),
      selectionInSidebar: true,
      onCluster: (content) => this.showMapResult(content),
      onMapResult: (content) => this.showMapResult(content),
      onSubMove: (id, lat, lon) => this.moveSub(id, lat, lon),
    }, $("dash-map-tools"));
    map.map.doubleClickZoom.disable();
    map.map.on("click", (e: { latlng: { lat: number; lng: number }; originalEvent: Event }) => {
      if (this.role !== "admin" || !this.placingSub) return;
      const target = e.originalEvent.target as Element | null;
      if (target?.closest(".leaflet-interactive")) return;
      this.placingSub = false;
      map.map.getContainer().classList.remove("placing-sub");
      this.updatePostePlacementButton(false);
      this.openAddPoste(e.latlng.lat, e.latlng.lng);
    });
    map.map.on("dblclick", (e: { latlng: { lat: number; lng: number }; originalEvent: Event }) => {
      if (this.role !== "admin" || this.linkingFrom) return;
      const t = e.originalEvent.target as Element | null;
      if (t && t.closest(".leaflet-interactive") && t.tagName !== "IMG") return;
      this.openAddPoste(e.latlng.lat, e.latlng.lng);
    });
    map.map.on("contextmenu", (e: { latlng: { lat: number; lng: number }; originalEvent: Event }) => {
      e.originalEvent.preventDefault();
      if (this.role !== "admin" || this.linkingFrom) return;
      this.openAddPoste(e.latlng.lat, e.latlng.lng);
    });
    this.mapInst = map;
    return map;
  }

  show() {
    const map = this.ensureMap();
    map.map.invalidateSize();
    // The map is created while its tab is hidden (size 0): the island fit is only right once it is visible.
    if (!this.fitted) {
      map.fitCorsica();
      this.fitted = true;
    }
    if (this.role === "admin") this.load();
    else this.openLogin();
  }

  async refreshSession() {
    try {
      const me = await api.me();
      this.setRole(me.role === "admin" ? "admin" : null);
    } catch {
      this.setRole(null);
    }
  }

  private setRole(role: "admin" | null) {
    this.role = role;
    const status = $("dash-sidebar-status");
    status.textContent = role === "admin" ? "Session administrateur active" : "Session requise";
    status.dataset.state = role === "admin" ? "active" : "locked";
    if (role !== "admin") this.cancelPostePlacement();
    document.body.classList.toggle("dash-authed", role === "admin");
    $("dash-work").classList.toggle("hidden", role !== "admin");
    $("dash-bottom-toggle")?.classList.toggle("hidden", role !== "admin");
    $("dash-epoch")?.classList.add("hidden");
    $("dash-bottom-toggle")?.setAttribute("aria-expanded", "false");
    $("dash-gate")?.classList.toggle("hidden", role === "admin");
    $("dash-who")?.classList.toggle("hidden", role !== "admin");
    this.onRoleChange?.(role);
    if (role === "admin") {
      this.closeLogin();
      if (this.mapInst) this.load();
    } else if (document.body.classList.contains("dash-mode")) {
      this.openLogin();
    } else {
      this.closeLogin();
    }
  }

  private onLoginKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") this.closeLogin();
  };

  private openLogin() {
    if (this.role === "admin") return;
    const box = $("dash-login");
    if (!box) return;
    box.classList.remove("hidden");
    const err = $("dash-login-err");
    if (err) err.textContent = "";
    document.removeEventListener("keydown", this.onLoginKey);
    document.addEventListener("keydown", this.onLoginKey);
    const input = $<HTMLInputElement>("dash-password");
    input.value = "";
    $("dash-gate")?.classList.add("hidden");
    queueMicrotask(() => input.focus());
  }

  private closeLogin() {
    $("dash-login")?.classList.add("hidden");
    document.removeEventListener("keydown", this.onLoginKey);
    if (this.role !== "admin") $("dash-gate")?.classList.remove("hidden");
  }

  private async login() {
    const password = $<HTMLInputElement>("dash-password").value;
    const err = $("dash-login-err");
    err.textContent = "";
    try {
      await api.login("admin", password);
      $<HTMLInputElement>("dash-password").value = "";
      this.setRole("admin");
    } catch (e) {
      err.textContent = (e as Error).message;
      $<HTMLInputElement>("dash-password").focus();
    }
  }

  private async logout() {
    await api.logout();
    this.setRole(null);
  }

  async load() {
    if (this.role !== "admin" || !this.mapInst) return;
    try {
      this.state = await api.state(this.at, []);
      this.mapInst.clearPreview();
      this.mapInst.render(this.state);
      this.renderKpis();
      this.reselect();
      await this.refreshHistory();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private ficheHint() {
    return `<p class="muted">Cliquez un poste ou une ligne pour le détail. Double-clic sur la carte pour ajouter un poste.</p>`;
  }

  private reselect() {
    if (!this.selected || !this.state) return;
    if (this.selected.type === "sub") {
      const s = this.state.substations.find((x) => x.id === this.selected!.id);
      if (s) this.selectSub(s);
      else {
        this.selected = undefined;
        this.hideSubPanel();
        $("dash-detail").innerHTML = this.ficheHint();
      }
    } else {
      const l = this.state.lines.find((x) => x.id === this.selected!.id);
      if (l) this.selectLine(l);
      else {
        this.selected = undefined;
        this.hideSubPanel();
        $("dash-detail").innerHTML = this.ficheHint();
      }
    }
  }

  private paintHistory(h: HistoryState) {
    const u = $("dash-undo") as HTMLButtonElement | null;
    const r = $("dash-redo") as HTMLButtonElement | null;
    const hint = $("dash-undo-hint");
    if (u) {
      u.disabled = !h.undo;
      u.title = h.undo ? `Annuler : ${h.undo.label} (Ctrl+Z)` : "Rien à annuler";
    }
    if (r) {
      r.disabled = !h.redo;
      r.title = h.redo ? `Rétablir : ${h.redo.label} (Ctrl+Maj+Z)` : "Rien à rétablir";
    }
    if (hint) hint.textContent = h.undo ? `Dernière action : ${h.undo.label}` : "Aucune action à annuler.";
  }

  private async refreshHistory() {
    if (this.role !== "admin") return;
    try {
      this.paintHistory(await api.history());
    } catch {
      this.paintHistory({ undo: null, redo: null });
    }
  }

  private onHistoryKey(e: KeyboardEvent) {
    if (this.role !== "admin" || !document.body.classList.contains("dash-mode")) return;
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
    if ((e.target as HTMLElement | null)?.closest("input, textarea, select")) return;
    e.preventDefault();
    if (e.shiftKey) this.redo();
    else this.undo();
  }

  private async undo() {
    try {
      const r = await api.undo();
      toast(r.undid ? `Annulé : ${r.undid.label}` : "Annulé");
      this.paintHistory(r);
      await this.load();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private async redo() {
    try {
      const r = await api.redo();
      toast(r.redid ? `Rétabli : ${r.redid.label}` : "Rétabli");
      this.paintHistory(r);
      await this.load();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private renderKpis() {
    const box = $("dash-kpis");
    if (!box || !this.state) return;
    const k = this.state.analysis.kpis;
    box.innerHTML = `<div class="kpi"><span>Postes</span><b>${k.postes}</b></div>
      <div class="kpi"><span>Non alimentés</span><b>${k.postes_non_alimentes}</b></div>
      <div class="kpi"><span>N-1 fragile</span><b>${k.postes_fragiles}</b></div>
      <div class="kpi"><span>Robustesse</span><b>${k.robustesse} %</b></div>`;
  }

  private onModalKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") this.closeAddPoste();
  };

  private updatePostePlacementButton(placing: boolean) {
    const btn = $("dash-add-sub") as HTMLButtonElement | null;
    if (!btn) return;
    btn.textContent = placing ? "Annuler le placement" : "＋ Ajouter un poste";
    btn.classList.toggle("secondary", placing);
  }

  private startPostePlacement() {
    if (this.placingSub) {
      this.cancelPostePlacement();
      return;
    }
    this.closeAddPoste();
    this.placingSub = true;
    this.ensureMap().map.getContainer().classList.add("placing-sub");
    this.updatePostePlacementButton(true);
    toast("Cliquez sur la carte pour placer le nouveau poste. Échap pour annuler.");
  }

  private cancelPostePlacement() {
    this.placingSub = false;
    this.mapInst?.map.getContainer().classList.remove("placing-sub");
    this.updatePostePlacementButton(false);
  }

  private closeAddPoste(clearPending = true) {
    this.modal?.remove();
    this.modal = undefined;
    document.removeEventListener("keydown", this.onModalKey);
    if (clearPending) this.pending = undefined;
  }

  /** Create-poste form in a popup so the sidebar (date, KPI, fiche) stays as is. */
  private openAddPoste(lat: number, lon: number) {
    this.cancelPostePlacement();
    this.closeAddPoste();
    this.pending = { lat, lon };
    const m = document.createElement("div");
    m.className = "modal";
    m.innerHTML = `
      <div class="modal-box dash-create">
        <div class="modal-head">
          <h3>Nouveau poste <small class="muted">${lat.toFixed(4)}, ${lon.toFixed(4)} · date d'effet ${esc(this.at)}</small></h3>
          <button type="button" id="modal-close" title="Fermer (Échap)">✕</button>
        </div>
        <form class="dash-form" data-form="add-sub" data-wiz-step="1" data-wiz-total="3" data-wiz-submit="Créer le poste">
          ${this.wizardChrome(["Type", "Identité", "Puissance"])}
          <div class="wiz-pane" data-pane="1">
            <div class="kind-picks">${KINDS.map(({ kind, hint }) =>
              `<button type="button" class="kind-pick" data-kind="${kind}" title="${esc(hint)}">${esc(KIND_LABELS[kind])}</button>`).join("")}</div>
            <input type="hidden" name="kind" value="poste" />
          </div>
          <div class="wiz-pane hidden" data-pane="2">
            <label>Nom <input name="name" maxlength="80" placeholder="ex. Poste source Nord" /></label>
            <label>Mise en service <input name="commissioned_at" type="datetime-local" value="${esc(this.at)}" /></label>
          </div>
          <div class="wiz-pane hidden" data-pane="3">
            <label class="f-load">Charge MW <input name="load_mw" type="number" step="0.1" min="0" value="25" /></label>
            <label class="f-src hidden">Puissance MW <input name="source_mw" type="number" step="0.1" min="0" /></label>
            <label class="f-ic hidden">Tension kV
              <select name="voltage_kv"><option value="150">150</option><option value="200">200</option></select>
            </label>
            <label class="f-load">Reprise HTA hiver MW <input name="backup_winter_mw" type="number" step="0.1" min="0" /></label>
            <label class="f-load">Reprise HTA été MW <input name="backup_summer_mw" type="number" step="0.1" min="0" /></label>
          </div>
          <div class="wiz-nav row wrap"></div>
        </form>
      </div>`;
    document.body.appendChild(m);
    this.modal = m;
    document.addEventListener("keydown", this.onModalKey);
    m.querySelector("#modal-close")!.addEventListener("click", () => this.closeAddPoste());
    m.addEventListener("click", (e) => {
      if (e.target === m) this.closeAddPoste();
      else this.onDetailClick(e.target as HTMLElement);
    });
    m.querySelector("form")!.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.submitAddPoste();
    });
    m.querySelectorAll<HTMLElement>(".kind-pick").forEach((b) =>
      b.addEventListener("click", () => this.highlightKind(b.dataset.kind!)));
    this.highlightKind("poste");
    const form = m.querySelector<HTMLFormElement>("form");
    if (form) this.setWizardStep(form, 1);
  }

  private highlightKind(kind: string) {
    const root = this.modal ?? $("dash-detail");
    root.querySelectorAll<HTMLElement>(".kind-pick").forEach((b) =>
      b.classList.toggle("on", b.dataset.kind === kind));
    const hid = root.querySelector<HTMLInputElement>("input[name=kind]");
    if (hid) hid.value = kind;
    root.querySelectorAll(".f-load").forEach((el) => el.classList.toggle("hidden", kind !== "poste"));
    root.querySelector(".f-src")?.classList.toggle("hidden", kind === "poste");
    root.querySelector(".f-ic")?.classList.toggle("hidden", kind !== "interconnexion");
  }

  private async submitAddPoste() {
    const form = this.modal?.querySelector("form");
    if (!form || !this.pending) return;
    const fd = new FormData(form);
    const kind = String(fd.get("kind") || "poste") as Substation["kind"];
    const name = String(fd.get("name") || "").trim();
    if (!name) {
      toast("Indiquez un nom.", true);
      return;
    }
    const body: Record<string, unknown> = {
      name,
      kind,
      lat: this.pending.lat,
      lon: this.pending.lon,
      commissioned_at: String(fd.get("commissioned_at") || this.at),
    };
    if (kind === "poste") {
      body.load_mw = Number(fd.get("load_mw"));
      const w = fd.get("backup_winter_mw"), su = fd.get("backup_summer_mw");
      if (String(w)) body.backup_winter_mw = Number(w);
      if (String(su)) body.backup_summer_mw = Number(su);
    } else body.source_mw = Number(fd.get("source_mw"));
    if (kind === "interconnexion") body.voltage_kv = Number(fd.get("voltage_kv") || 150);
    try {
      const created = await api.adminJson<{ id: string }>("POST", "/api/admin/substations", body);
      toast(`« ${String(body.name)} » créé (${created.id})`);
      this.closeAddPoste(false);
      this.pending = undefined;
      await this.load();
      const s = this.state?.substations.find((x) => x.id === created.id);
      if (s) this.selectSub(s);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private onSubClick(s: Substation) {
    if (this.linkingFrom) {
      if (s.id === this.linkingFrom.id) {
        toast("Choisissez un autre poste.");
        return;
      }
      this.openAddLine(this.linkingFrom, s);
      return;
    }
    this.selectSub(s);
  }

  private showMapResult(content: HTMLElement | string) {
    this.selected = undefined;
    this.hideSubPanel();
    const box = $("dash-detail");
    box.classList.remove("muted");
    if (typeof content === "string") box.innerHTML = content;
    else box.replaceChildren(content);
  }

  private startLink(id: string) {
    const s = this.state?.substations.find((x) => x.id === id);
    if (!s) return;
    this.linkingFrom = s;
    document.body.classList.add("dash-linking");
    toast(`Relier « ${s.name} » : cliquez le poste d'arrivée, ou choisissez-le dans la liste.`);
  }

  private cancelLink() {
    this.linkingFrom = undefined;
    document.body.classList.remove("dash-linking");
  }

  private subById(id?: string | null): Substation | undefined {
    return id ? this.state?.substations.find((x) => x.id === id) : undefined;
  }

  private later(...ts: (string | null | undefined)[]): string {
    const xs = [...ts, this.at].filter((x): x is string => Boolean(x));
    return xs.sort()[xs.length - 1];
  }

  private haversineKm(a: Substation, b: Substation): number {
    const p1 = (a.lat * Math.PI) / 180, p2 = (b.lat * Math.PI) / 180;
    const dphi = ((b.lat - a.lat) * Math.PI) / 180, dl = ((b.lon - a.lon) * Math.PI) / 180;
    const h = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(h));
  }

  private suggestedTech(a: Substation, b?: Substation): string {
    const ic = a.kind === "interconnexion" ? a : b?.kind === "interconnexion" ? b : undefined;
    if (!ic) return "aerien";
    return ic.voltage_kv === 200 ? "hvdc" : "sous-marin";
  }

  private destOptions(fromId: string, selected?: string): string {
    const list = [...(this.state?.substations ?? [])]
      .filter((s) => s.id !== fromId)
      .sort((a, b) => a.name.localeCompare(b.name, "fr"));
    return [`<option value="">Choisir le poste d'arrivée…</option>`]
      .concat(list.map((s) =>
        `<option value="${esc(s.id)}"${s.id === selected ? " selected" : ""}>${esc(s.name)} (${esc(s.id)})</option>`))
      .join("");
  }

  private techPicks(selected: string): string {
    const types = this.cfg.line_types ?? {};
    const entries = Object.keys(types).length
      ? Object.entries(types)
      : Object.entries(TECH_LABELS).map(([k, v]) => [k, { label: v }] as const);
    return `<div class="kind-picks tech-picks">${entries.map(([k, v]) =>
      `<button type="button" class="tech-pick${k === selected ? " on" : ""}" data-tech="${esc(k)}">${esc(v.label)}</button>`).join("")}</div>
      <input type="hidden" name="tech" value="${esc(selected)}" />`;
  }

  private wizardChrome(labels: string[]): string {
    return `<ol class="wiz-dots">${labels.map((l, i) =>
      `<li><button type="button" data-act="wiz-goto" data-step="${i + 1}">${esc(l)}</button></li>`).join("")}</ol>`;
  }

  private setWizardStep(form: HTMLFormElement, step: number) {
    const total = Number(form.dataset.wizTotal || 1);
    step = Math.max(1, Math.min(total, step));
    form.dataset.wizStep = String(step);
    form.querySelectorAll<HTMLElement>(".wiz-pane").forEach((p) =>
      p.classList.toggle("hidden", Number(p.dataset.pane) !== step));
    form.querySelectorAll<HTMLElement>(".wiz-dots li").forEach((li, i) => {
      li.classList.toggle("on", i + 1 === step);
      li.classList.toggle("done", i + 1 < step);
    });
    const nav = form.querySelector(".wiz-nav");
    if (!nav) return;
    const submit = form.dataset.wizSubmit || "Enregistrer";
    const embed = form.dataset.wizEmbed === "1";
    nav.innerHTML = `${step > 1
      ? `<button type="button" data-act="wiz-back">Retour</button>`
      : (embed ? `<button type="button" data-act="wiz-cancel">Annuler</button>` : `<span></span>`)}
      ${step < total
        ? `<button type="button" class="primary" data-act="wiz-next">Suivant</button>`
        : `<button type="submit" class="primary">${esc(submit)}</button>`}`;
  }

  private wizardPaneOk(form: HTMLFormElement, step: number): boolean {
    const pane = form.querySelector<HTMLElement>(`.wiz-pane[data-pane="${step}"]`);
    if (pane?.querySelector("select[name=to_id]")) {
      const to = form.dataset.to || form.querySelector<HTMLSelectElement>("select[name=to_id]")?.value;
      if (!to) {
        toast("Choisissez le poste d'arrivée.", true);
        return false;
      }
    }
    const name = pane?.querySelector<HTMLInputElement>("input[name=name]");
    if (name && !name.value.trim()) {
      name.reportValidity();
      return false;
    }
    return true;
  }

  private wizardNext(form: HTMLFormElement) {
    const step = Number(form.dataset.wizStep || 1);
    if (!this.wizardPaneOk(form, step)) return;
    this.setWizardStep(form, step + 1);
  }

  private wizardGoto(form: HTMLFormElement, target: number) {
    const total = Number(form.dataset.wizTotal || 1);
    target = Math.max(1, Math.min(total, target));
    let step = Number(form.dataset.wizStep || 1);
    if (target === step) return;
    if (target < step) {
      this.setWizardStep(form, target);
      return;
    }
    while (step < target) {
      if (!this.wizardPaneOk(form, step)) return;
      step += 1;
      this.setWizardStep(form, step);
    }
  }

  private lineFormHtml(from: Substation, to?: Substation, embed = false): string {
    const tech = this.suggestedTech(from, to);
    const spec = this.cfg.line_types?.[tech] ?? { capacity_mw: 80, voltages_kv: [90], label: tech };
    const factor = this.cfg.planner?.detour_factor ?? 1.15;
    const km = to ? +(this.haversineKm(from, to) * factor).toFixed(2) : "";
    const name = to ? `${from.name} – ${to.name}` : "";
    const at = this.later(from.commissioned_at, to?.commissioned_at);
    const destStep = !to;
    const total = destStep ? 3 : 2;
    const specStep = destStep ? 3 : 2;
    const labels = destStep ? ["Type", "Arrivée", "Caractéristiques"] : ["Type", "Caractéristiques"];
    const destFields = to
      ? `<input type="hidden" name="to_id" value="${esc(to.id)}" />`
      : `<label>Poste d'arrivée
           <select name="to_id">${this.destOptions(from.id)}</select>
         </label>
         <p class="muted small">ou <button type="button" data-act="link" data-id="${esc(from.id)}">choisir sur la carte</button></p>`;
    return `<form class="dash-form" data-form="line" data-from="${esc(from.id)}"${to ? ` data-to="${esc(to.id)}"` : ""}${embed ? ` data-wiz-embed="1"` : ""} data-wiz-step="1" data-wiz-total="${total}" data-wiz-submit="Créer la ligne">
      ${this.wizardChrome(labels)}
      <div class="wiz-pane" data-pane="1">
        <p class="muted small">${to ? `${esc(from.name)} → ${esc(to.name)}` : `Depuis ${esc(from.name)}`}</p>
        <span class="muted small">Type de câble</span>
        ${this.techPicks(tech)}
      </div>
      ${destStep ? `<div class="wiz-pane hidden" data-pane="2">${destFields}</div>` : destFields}
      <div class="wiz-pane hidden" data-pane="${specStep}">
        <label>Nom <input name="name" maxlength="120" value="${esc(name)}" data-auto="${to ? "1" : ""}" /></label>
        <label>Tension kV <input name="voltage_kv" type="number" step="1" value="${spec.voltages_kv?.[0] ?? 90}" /></label>
        <label>Longueur km <input name="length_km" type="number" step="0.01" min="0.01" value="${km}" placeholder="calculée à la sélection" /></label>
        <label>Capacité MW <input name="capacity_mw" type="number" step="0.1" min="0" value="${spec.capacity_mw}" /></label>
        <label>Intensité admissible A <span class="muted">(remplit la capacité)</span>
          <input name="current_a" type="number" step="1" min="0" /></label>
        <label class="check"><input type="checkbox" name="normally_open" /> Bouclage (normalement ouvert)</label>
        <label>Fermeture proposée au-delà de MW <input name="close_above_mw" type="number" step="1" min="0" /></label>
        <label>Mise en service <input name="commissioned_at" type="datetime-local" value="${esc(at)}" /></label>
      </div>
      <div class="wiz-nav row wrap"></div>
    </form>`;
  }

  private mountLineWizard(root: HTMLElement) {
    const form = root.querySelector<HTMLFormElement>("form[data-form=line]");
    this.bindLineForm(root);
    if (form) this.setWizardStep(form, 1);
  }

  private startAddLine(fromId: string) {
    const from = this.subById(fromId);
    if (!from) return;
    const host = !this.subPanel().classList.contains("hidden") ? this.subPanel() : $("dash-detail");
    const box = host.querySelector<HTMLElement>(".dash-line-wiz");
    if (!box) {
      this.openAddLine(from);
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = `<h5>Nouvelle ligne</h5>${this.lineFormHtml(from, undefined, true)}`;
    host.querySelector<HTMLElement>("[data-act=add-line]")?.classList.add("hidden");
    this.mountLineWizard(box);
  }

  private cancelAddLine(form: HTMLFormElement) {
    const box = form.closest<HTMLElement>(".dash-line-wiz");
    if (!box) return;
    box.classList.add("hidden");
    box.innerHTML = "";
    const host = box.parentElement;
    host?.querySelector<HTMLElement>("[data-act=add-line]")?.classList.remove("hidden");
  }

  private bindLineForm(root: HTMLElement = $("dash-detail")) {
    const form = root.querySelector<HTMLFormElement>("form[data-form=line]");
    if (!form) return;
    form.querySelector<HTMLInputElement>("input[name=current_a]")?.addEventListener("input", (ev) => {
      const i = Number((ev.target as HTMLInputElement).value);
      const u = Number(form.querySelector<HTMLInputElement>("input[name=voltage_kv]")?.value || 90);
      const pf = this.cfg.analysis.transformer_power_factor ?? 0.95;
      if (i > 0) {
        const cap = form.querySelector<HTMLInputElement>("input[name=capacity_mw]");
        if (cap) cap.value = String(+((Math.sqrt(3) * u * i * pf) / 1000).toFixed(1));
      }
    });
    form.querySelector<HTMLInputElement>("input[name=name]")?.addEventListener("input", (ev) => {
      (ev.target as HTMLInputElement).dataset.auto = "";
    });
  }

  private applyTechDefaults(form: HTMLFormElement | null, tech: string) {
    if (!form) return;
    const spec = this.cfg.line_types?.[tech];
    if (!spec) return;
    const amps = form.querySelector<HTMLInputElement>("input[name=current_a]")?.value;
    const cap = form.querySelector<HTMLInputElement>("input[name=capacity_mw]");
    if (cap && !amps) cap.value = String(spec.capacity_mw);
    const uEl = form.querySelector<HTMLInputElement>("input[name=voltage_kv]");
    if (uEl) {
      const from = this.subById(form.dataset.from);
      const to = this.subById(form.dataset.to || form.querySelector<HTMLSelectElement>("select[name=to_id]")?.value);
      let v = spec.voltages_kv?.[0] ?? 90;
      for (const s of [from, to]) {
        if (s?.kind === "interconnexion" && spec.voltages_kv?.includes(s.voltage_kv)) v = s.voltage_kv;
      }
      uEl.value = String(v);
    }
  }

  private highlightTech(tech: string, root: ParentNode = $("dash-detail")) {
    root.querySelectorAll<HTMLElement>(".tech-pick").forEach((b) =>
      b.classList.toggle("on", b.dataset.tech === tech));
    const hid = (root instanceof HTMLFormElement ? root : root.querySelector("form[data-form=line]"))
      ?.querySelector<HTMLInputElement>("input[name=tech]");
    if (hid) hid.value = tech;
    const form = root instanceof HTMLFormElement ? root : root.querySelector<HTMLFormElement>("form[data-form=line]");
    this.applyTechDefaults(form, tech);
  }

  private onDestChange(form: HTMLFormElement) {
    const from = this.subById(form.dataset.from);
    const to = this.subById(form.querySelector<HTMLSelectElement>("select[name=to_id]")?.value);
    if (!from || !to) return;
    const km = form.querySelector<HTMLInputElement>("input[name=length_km]");
    if (km) km.value = String(+(this.haversineKm(from, to) * (this.cfg.planner?.detour_factor ?? 1.15)).toFixed(2));
    const name = form.querySelector<HTMLInputElement>("input[name=name]");
    if (name && (!name.value || name.dataset.auto === "1")) {
      name.value = `${from.name} – ${to.name}`;
      name.dataset.auto = "1";
    }
    const at = form.querySelector<HTMLInputElement>("input[name=commissioned_at]");
    if (at) at.value = this.later(from.commissioned_at, to.commissioned_at);
    this.highlightTech(this.suggestedTech(from, to), form);
  }

  private openAddLine(a: Substation, b?: Substation) {
    this.cancelLink();
    this.hideSubPanel();
    $("dash-detail").innerHTML = `<h4>Nouvelle ligne</h4>${this.lineFormHtml(a, b)}`;
    this.mountLineWizard($("dash-detail"));
  }

  private async submitLine(form: HTMLFormElement) {
    const fd = new FormData(form);
    const toId = form.dataset.to || String(fd.get("to_id") || "").trim();
    if (!toId) {
      toast("Choisissez le poste d'arrivée.", true);
      return;
    }
    const body: Record<string, unknown> = {
      from_id: form.dataset.from, to_id: toId,
      name: String(fd.get("name") || "").trim(),
      tech: String(fd.get("tech") || "aerien"),
      voltage_kv: Number(fd.get("voltage_kv") || 90),
      normally_open: fd.get("normally_open") === "on",
      commissioned_at: String(fd.get("commissioned_at") || this.at),
    };
    const length = Number(fd.get("length_km"));
    if (Number.isFinite(length) && length > 0) body.length_km = length;
    const cap = Number(fd.get("capacity_mw"));
    if (Number.isFinite(cap) && cap > 0) body.capacity_mw = cap;
    const close = this.num(fd, "close_above_mw");
    if (close != null) body.close_above_mw = close;
    try {
      const created = await api.adminJson<{ id: string; name: string; tech: string }>("POST", "/api/admin/lines", body);
      toast(`Ligne ${TECH_LABELS[created.tech] ?? created.tech} créée (${created.id})`);
      this.cancelLink();
      await this.load();
      const l = this.state?.lines.find((x) => x.id === created.id);
      if (l) this.selectLine(l);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private selectSub(s: Substation) {
    this.selected = { type: "sub", id: s.id };
    const sec = s.security ? SECURITY_LABELS[s.security] : (s.active ? "—" : "projet / déposé");
    const mwField = s.kind === "poste"
      ? `<label>Charge MW <input name="load_mw" type="number" step="0.1" min="0" value="${s.load_mw ?? 0}" /></label>
         <label>Reprise HTA hiver MW <input name="backup_winter_mw" type="number" step="0.1" min="0" value="${s.backup_winter_mw ?? ""}" /></label>
         <label>Reprise HTA été MW <input name="backup_summer_mw" type="number" step="0.1" min="0" value="${s.backup_summer_mw ?? ""}" /></label>`
      : `<label>Puissance MW <input name="source_mw" type="number" step="0.1" min="0" value="${s.source_mw ?? 0}" /></label>
         ${s.kind === "interconnexion" ? `<label>Tension kV <select name="voltage_kv">
           <option value="150"${s.voltage_kv === 150 ? " selected" : ""}>150</option>
           <option value="200"${s.voltage_kv === 200 ? " selected" : ""}>200</option></select></label>` : ""}`;
    const isolated = s.security === "non_alimente" || (s.active && (s.paths ?? 0) < 1);
    const html = `<div class="dash-sub-head">
      <h4>${esc(s.name)}</h4>
      <button type="button" data-act="close-panel" title="Fermer">✕</button>
    </div>
      <p class="muted small">${esc(KIND_LABELS[s.kind] ?? s.kind)} · ${esc(sec)} · ${s.paths ?? 0} chemin(s) · glisser le point pour déplacer</p>
      <form class="dash-form" data-form="edit-sub" data-id="${esc(s.id)}">
        <label>Nom <input name="name" required maxlength="80" value="${esc(s.name)}" /></label>
        <div class="row wrap"><label>Latitude <input name="lat" type="number" step="0.000001" required value="${s.lat}" /></label>
          <label>Longitude <input name="lon" type="number" step="0.000001" required value="${s.lon}" /></label></div>
        ${mwField}
        <button type="submit">Enregistrer</button>
      </form>
      ${isolated ? `<p class="warn small">Ce poste n'est pas alimenté. Reliez-le à un poste existant.</p>` : ""}
      <button type="button" data-act="add-line" data-id="${esc(s.id)}">＋ Ajouter une nouvelle ligne</button>
      <div class="dash-line-wiz hidden"></div>
      <div class="row wrap">
        <button type="button" data-act="propose" data-id="${esc(s.id)}">Proposer un raccordement</button>
        <button type="button" data-act="decom-sub" data-id="${esc(s.id)}">Déposer</button>
        <button type="button" data-act="del-sub" data-id="${esc(s.id)}" class="btn-del">Supprimer</button>
      </div>`;
    const panel = this.subPanel();
    panel.classList.remove("hidden");
    panel.innerHTML = html;
    $("dash-detail").innerHTML = this.ficheHint();
  }

  private num(fd: FormData, key: string): number | undefined {
    const v = String(fd.get(key) ?? "").trim();
    return v === "" ? undefined : Number(v);
  }

  private async submitEditPoste(form: HTMLFormElement) {
    const id = form.dataset.id;
    if (!id) return;
    const fd = new FormData(form);
    const body: Record<string, unknown> = { name: String(fd.get("name") || "").trim() };
    const lat = this.num(fd, "lat"), lon = this.num(fd, "lon");
    if (lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      toast("Indiquez une latitude et une longitude valides.", true);
      return;
    }
    body.lat = lat;
    body.lon = lon;
    const load = this.num(fd, "load_mw"), src = this.num(fd, "source_mw");
    if (load != null) body.load_mw = load;
    if (src != null) body.source_mw = src;
    const w = this.num(fd, "backup_winter_mw"), su = this.num(fd, "backup_summer_mw");
    if (w != null) body.backup_winter_mw = w;
    if (su != null) body.backup_summer_mw = su;
    const u = this.num(fd, "voltage_kv");
    if (u != null) body.voltage_kv = u;
    try {
      await api.adminJson("PATCH", `/api/admin/substations/${encodeURIComponent(id)}`, body);
      toast("Poste mis à jour.");
      await this.load();
      const s = this.state?.substations.find((x) => x.id === id);
      if (s) this.selectSub(s);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private async moveSub(id: string, lat: number, lon: number) {
    try {
      await api.adminJson("PATCH", `/api/admin/substations/${encodeURIComponent(id)}`, { lat, lon });
      toast("Position enregistrée.");
      await this.load();
      const s = this.state?.substations.find((x) => x.id === id);
      if (s) this.selectSub(s);
    } catch (e) {
      toast((e as Error).message, true);
      await this.load();
    }
  }

  private selectLine(l: LineState) {
    this.selected = { type: "line", id: l.id };
    this.hideSubPanel();
    const types = this.cfg.line_types ?? {};
    const techs = Object.entries(types).map(([k, v]) =>
      `<option value="${esc(k)}"${k === l.tech ? " selected" : ""}>${esc(v.label)}</option>`).join("")
      || `<option value="${esc(l.tech)}">${esc(TECH_LABELS[l.tech] ?? l.tech)}</option>`;
    const formHtml = `<form class="dash-form" data-form="edit-line" data-id="${esc(l.id)}" data-wiz-step="1" data-wiz-total="2" data-wiz-submit="Enregistrer">
        ${this.wizardChrome(["Identité", "Caractéristiques"])}
        <div class="wiz-pane" data-pane="1">
          <label>Nom <input name="name" maxlength="120" value="${esc(l.name)}" /></label>
          <label>Type <select name="tech">${techs}</select></label>
        </div>
        <div class="wiz-pane hidden" data-pane="2">
          <label>Tension kV <input name="voltage_kv" type="number" value="${l.voltage_kv}" /></label>
          <label>Longueur km <input name="length_km" type="number" step="0.01" value="${l.length_km}" /></label>
          <label>Capacité MW <input name="capacity_mw" type="number" step="0.1" value="${l.capacity_mw}" /></label>
          <label>Réactance Ω/km <input name="reactance_ohm_per_km" type="number" step="0.01" min="0" placeholder="valeur globale" value="${l.reactance_ohm_per_km ?? ""}" /></label>
          <label class="check"><input type="checkbox" name="normally_open"${l.normally_open ? " checked" : ""} /> Bouclage</label>
        </div>
        <div class="wiz-nav row wrap"></div>
      </form>`;
    $("dash-detail").innerHTML = `<h4>${esc(l.name)}</h4>
      <p class="muted small">${esc(STATUS_LABELS[l.status])} · ${l.from_id} ↔ ${l.to_id}</p>
      ${formHtml}
      <button type="button" data-act="add-line" data-id="${esc(l.from_id)}">＋ Ajouter une nouvelle ligne</button>
      <div class="dash-line-wiz hidden"></div>
      <div class="row wrap">
        <button type="button" data-act="decom-line" data-id="${esc(l.id)}">Déposer</button>
        <button type="button" data-act="del-line" data-id="${esc(l.id)}" class="btn-del">Supprimer</button>
      </div>`;
    const edit = $("dash-detail").querySelector<HTMLFormElement>("form[data-form=edit-line]");
    if (edit) this.setWizardStep(edit, 1);
  }

  private async submitEditLine(form: HTMLFormElement) {
    const id = form.dataset.id;
    if (!id) return;
    const fd = new FormData(form);
    const name = String(fd.get("name") || "").trim();
    if (!name) {
      toast("Indiquez un nom.", true);
      return;
    }
    const body: Record<string, unknown> = {
      name,
      tech: String(fd.get("tech")),
      voltage_kv: Number(fd.get("voltage_kv")),
      length_km: Number(fd.get("length_km")),
      capacity_mw: Number(fd.get("capacity_mw")),
      normally_open: fd.get("normally_open") === "on",
    };
    const x = this.num(fd, "reactance_ohm_per_km");
    if (x != null) body.reactance_ohm_per_km = x;
    try {
      await api.adminJson("PATCH", `/api/admin/lines/${encodeURIComponent(id)}`, body);
      toast("Ligne mise à jour.");
      await this.load();
      const l = this.state?.lines.find((x) => x.id === id);
      if (l) this.selectLine(l);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private onDetailClick(el: HTMLElement) {
    const kind = el.closest<HTMLElement>(".kind-pick")?.dataset.kind;
    if (kind) this.highlightKind(kind);
    const techBtn = el.closest<HTMLElement>(".tech-pick");
    if (techBtn?.dataset.tech) {
      const form = techBtn.closest<HTMLFormElement>("form[data-form=line]")
        ?? (techBtn.closest("#dash-sub-panel") ? this.subPanel() : $("dash-detail"));
      this.highlightTech(techBtn.dataset.tech, form);
    }
    const card = el.closest<HTMLElement>(".opt-card");
    if (card && !el.closest("button")) {
      this.pinPreview(Number(card.dataset.opt));
      return;
    }
    const btn = el.closest<HTMLElement>("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act!;
    if (act === "wiz-next") {
      const form = btn.closest("form");
      if (form) this.wizardNext(form);
      return;
    }
    if (act === "wiz-back") {
      const form = btn.closest("form");
      if (form) this.setWizardStep(form, Number(form.dataset.wizStep || 2) - 1);
      return;
    }
    if (act === "wiz-goto") {
      const form = btn.closest("form");
      if (form) this.wizardGoto(form, Number(btn.dataset.step));
      return;
    }
    if (act === "wiz-cancel") {
      const form = btn.closest("form");
      if (form) this.cancelAddLine(form);
      return;
    }
    if (act === "close-panel") {
      this.closeSubPanel(btn);
      return;
    }
    if (act === "add-line") {
      this.startAddLine(btn.dataset.id!);
      return;
    }
    const id = btn.dataset.id!;
    if (act === "del-sub") this.del(`/api/admin/substations/${encodeURIComponent(id)}`);
    if (act === "decom-sub") this.decom(`/api/admin/substations/${encodeURIComponent(id)}/decommission`);
    if (act === "del-line") this.del(`/api/admin/lines/${encodeURIComponent(id)}`);
    if (act === "decom-line") this.decom(`/api/admin/lines/${encodeURIComponent(id)}/decommission`);
    if (act === "link") this.startLink(id);
    if (act === "propose") this.propose(id);
    if (act === "apply") {
      const opt = this.options[Number(btn.dataset.i)];
      if (opt && this.proposeId) this.applyOption(this.proposeId, opt);
    }
  }

  private closeSubPanel(btn: HTMLElement) {
    this.mapInst?.clearPreview();
    this.options = [];
    this.proposeId = undefined;
    if (btn.closest("#dash-sub-panel")) this.hideSubPanel();
    else $("dash-detail").innerHTML = this.ficheHint();
  }

  private pinPreview(i: number) {
    const o = this.options[i];
    if (!o) return;
    const host = this.subPanel().classList.contains("hidden") ? $("dash-detail") : this.subPanel();
    host.querySelectorAll<HTMLElement>(".opt-card").forEach((card, j) =>
      card.classList.toggle("on", j === i));
    this.mapInst?.setPreview(o.create, o.decommission.map((d) => d.id));
  }

  private async propose(id: string) {
    toast("Calcul des options de raccordement…");
    try {
      const res = await api.suggestConnection(id, this.at);
      this.proposeId = id;
      this.options = res.options;
      const labels: Record<string, string> = { antenna: "Antenne", double: "Double antenne", cut_in: "Entrée en coupure" };
      const cards = res.options.map((o, i) => `<article class="opt-card${i === 0 ? " best" : ""}" data-opt="${i}">
        <h5><span>${esc(labels[o.kind] ?? o.kind)} ${o.securise ? "· sécurisé" : o.n1_fragile ? "· N-1 fragile" : ""}</span>${i === 0 ? `<span class="opt-best">Meilleure option</span>` : ""}</h5>
        <p class="muted small">${o.km} km · ${o.cost_keur} k€ · ${o.paths} chemin(s)</p>
        <ul class="opt-reasons">${o.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
        <button type="button" class="primary" data-act="apply" data-id="${esc(id)}" data-i="${i}">Appliquer cette option</button>
      </article>`).join("");
      const host = this.subPanel().classList.contains("hidden") ? $("dash-detail") : this.subPanel();
      host.innerHTML = `<div class="dash-sub-head">
        <h4>Proposition de raccordement</h4>
        <button type="button" data-act="close-panel" title="Fermer">✕</button>
      </div>
        ${res.message ? `<p class="warn small">${esc(res.message)}</p>` : ""}
        <div class="opt-cards">${cards || `<p class="muted">Aucune option dans le rayon configuré.</p>`}</div>`;
      if (res.options.length) this.pinPreview(0);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private async applyOption(sid: string, opt: ConnectionOption) {
    if (!window.confirm("Créer les lignes de cette option (et déposer celles indiquées) à la date d'effet ?")) return;
    try {
      await api.applyConnection(sid, { at: this.at, create: opt.create, decommission: opt.decommission });
      toast("Option appliquée. Les KPI et le N-1 sont recalculés.");
      this.mapInst?.clearPreview();
      this.options = [];
      await this.load();
      const s = this.state?.substations.find((x) => x.id === sid);
      if (s) this.selectSub(s);
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private async decom(path: string) {
    const at = window.prompt("Date de dépose (YYYY-MM-DDTHH:MM)", this.at);
    if (!at) return;
    try {
      await api.adminJson("POST", path, { at });
      toast("Ouvrage déposé à la date indiquée.");
      await this.load();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }

  private async del(path: string) {
    if (!window.confirm("Supprimer définitivement ? L'action est journalisée et peut être annulée avec Ctrl+Z. Pour conserver l'historique d'un ouvrage de référence, utilisez « Déposer ».")) return;
    try {
      await api.adminJson("DELETE", path);
      toast("Ouvrage supprimé.");
      this.selected = undefined;
      this.hideSubPanel();
      $("dash-detail").innerHTML = this.ficheHint();
      await this.load();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }
}
