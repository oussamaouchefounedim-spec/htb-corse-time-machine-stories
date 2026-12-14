import { api } from "./api";
import { NetworkMap, type MapCallbacks } from "./mapview";
import type { CompareResult, Kpis, Meta } from "./types";
import { esc, fromMin, human, securityChip, statusChip, toMin, toast } from "./format";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const KPI_ROWS: [keyof Kpis, string, boolean][] = [
  ["robustesse", "Robustesse N-1 (%)", true],
  ["lines_in_service", "Lignes en service", true],
  ["lines_out", "Lignes hors service", false],
  ["km_out", "Km hors service", false],
  ["postes_non_alimentes", "Postes non alimentés", false],
  ["postes_fragiles", "Postes N-1 non garanti", false],
  ["import_mw", "Import disponible (MW)", true],
  ["load_mw", "Consommation (MW)", false],
  ["shed_mw", "Non desservi (MW)", false],
  ["overloads", "Surcharges", false],
  ["lines_degraded", "Lignes en état dégradé", false],
  ["local_mw", "Production locale (MW)", true],
];

export class Comparer {
  private mapA?: NetworkMap;
  private mapB?: NetworkMap;
  private last?: CompareResult;
  onChange?: (a: string, b: string) => void;

  constructor(meta: Meta, a?: string, b?: string) {
    const now = toMin(meta.now);
    $<HTMLInputElement>("c-a").value = a ?? fromMin(now);
    $<HTMLInputElement>("c-b").value = b ?? fromMin(now + 365 * 24 * 60);
    $("c-run").addEventListener("click", () => this.run());
    const toolsSidebar = $("compare-tools-sidebar");
    const toolsToggle = $<HTMLButtonElement>("compare-tools-toggle");
    const sidebar = $("compare-sidebar");
    const toggle = $<HTMLButtonElement>("compare-sidebar-toggle");
    const setCollapsed = (panel: HTMLElement, button: HTMLButtonElement, collapsed: boolean, expandLabel: string, collapseLabel: string, side: "left" | "right" = "left") => {
      panel.classList.toggle("is-collapsed", collapsed);
      button.setAttribute("aria-expanded", String(!collapsed));
      button.setAttribute("aria-label", collapsed ? expandLabel : collapseLabel);
      button.title = collapsed ? "Afficher le panneau" : "Replier le panneau";
      button.textContent = collapsed ? (side === "right" ? "‹" : "›") : (side === "right" ? "›" : "‹");
    };
    if (window.matchMedia("(max-width: 1100px)").matches) {
      setCollapsed(toolsSidebar, toolsToggle, true, "Déplier les outils des cartes", "Replier les outils des cartes");
      setCollapsed(sidebar, toggle, true, "Déplier la fiche", "Replier la fiche", "right");
    }
    toolsToggle.addEventListener("click", () => {
      const collapsed = toolsSidebar.classList.toggle("is-collapsed");
      setCollapsed(toolsSidebar, toolsToggle, collapsed, "Déplier les outils des cartes", "Replier les outils des cartes");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(sidebar, toggle, true, "Déplier la fiche", "Replier la fiche", "right");
      window.setTimeout(() => { this.mapA?.map.invalidateSize(); this.mapB?.map.invalidateSize(); }, 240);
    });
    toggle.addEventListener("click", () => {
      const collapsed = sidebar.classList.toggle("is-collapsed");
      setCollapsed(sidebar, toggle, collapsed, "Déplier la fiche", "Replier la fiche", "right");
      if (!collapsed && window.matchMedia("(max-width: 1100px)").matches)
        setCollapsed(toolsSidebar, toolsToggle, true, "Déplier les outils des cartes", "Replier les outils des cartes");
      window.setTimeout(() => { this.mapA?.map.invalidateSize(); this.mapB?.map.invalidateSize(); }, 240);
    });
    toolsSidebar.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
      const nav = button?.closest<HTMLElement>("[data-compare-nav]");
      if (!button || !nav) return;
      const networkMap = nav.dataset.compareNav === "a" ? this.mapA : this.mapB;
      if (!networkMap) return;
      if (button.dataset.action === "zoom-in") networkMap.map.zoomIn();
      else if (button.dataset.action === "zoom-out") networkMap.map.zoomOut();
      else if (button.dataset.action === "home") networkMap.fitCorsica();
    });

    // shortcuts written by the import of the loaded dataset (demo scenarios or EDF workbook dates);
    // "today" only makes sense when the dataset covers it (default_at is null)
    const presets: [string, string, string][] = [
      ...(meta.default_at ? [] : [["Aujourd'hui ↔ +1 an", fromMin(now), fromMin(now + 365 * 24 * 60)] as [string, string, string]]),
      ...meta.compare_presets.map((p) => [p.label, p.a, p.b] as [string, string, string]),
    ];
    $("c-presets").innerHTML = presets.map((p, i) => `<button data-i="${i}">${esc(p[0])}</button>`).join("");
    $("c-presets").querySelectorAll<HTMLElement>("button").forEach((btn) =>
      btn.addEventListener("click", () => {
        const p = presets[Number(btn.dataset.i)];
        $<HTMLInputElement>("c-a").value = p[1];
        $<HTMLInputElement>("c-b").value = p[2];
        this.run();
      }),
    );
  }

  /** Leaflet needs a visible container: create maps lazily when the tab is first shown. */
  show() {
    if (!this.mapA) {
      this.mapA = new NetworkMap($("map-a"), this.mapCallbacks(), $("compare-map-tools-a"));
      this.mapB = new NetworkMap($("map-b"), this.mapCallbacks(), $("compare-map-tools-b"));
      this.mapA.syncWith(this.mapB);
      this.run();
    } else {
      this.mapA.map.invalidateSize();
      this.mapB!.map.invalidateSize();
    }
  }

  async run() {
    const a = $<HTMLInputElement>("c-a").value;
    const b = $<HTMLInputElement>("c-b").value;
    if (!a || !b) return;
    try {
      this.last = await api.compare(a, b);
    } catch (e) {
      return toast(`Erreur : ${(e as Error).message}`, true);
    }
    this.onChange?.(a, b);
    const r = this.last;
    const changed = new Set(r.diff.map((d) => d.line_id));
    this.mapA!.render(r.a, changed);
    this.mapB!.render(r.b, changed);
    const label = (t: string, fc: boolean) => `${human(t)} <span class="tag ${fc ? "forecast" : ""}">${fc ? "Prévisionnel" : "Historique"}</span>`;
    $("c-title-a").innerHTML = `A · ${label(r.a.at, r.a.is_forecast)}`;
    $("c-title-b").innerHTML = `B · ${label(r.b.at, r.b.is_forecast)}`;

    $("c-kpis").innerHTML = `<tr><th></th><th>A</th><th>B</th><th>Δ</th></tr>` + KPI_ROWS.map(([k, label, higherIsBetter]) => {
      const d = r.kpi_delta[k];
      const cls = d === 0 ? "" : (d > 0) === higherIsBetter ? "up" : "down";
      return `<tr><td>${label}</td><td>${r.a.analysis.kpis[k]}</td><td>${r.b.analysis.kpis[k]}</td>
        <td class="${cls}">${d > 0 ? "+" : ""}${Math.round(d * 10) / 10}</td></tr>`;
    }).join("");

    $("c-diff").innerHTML = r.diff.length
      ? `<tr><th>Ligne</th><th>A</th><th>B</th></tr>` + r.diff
          .map((d) => `<tr data-id="${d.line_id}" class="clickable"><td>${esc(d.name)}</td><td>${statusChip(d.status_a)}</td><td>${statusChip(d.status_b)}</td></tr>`)
          .join("")
      : `<tr><td class="muted">Aucune différence de topologie entre A et B.</td></tr>`;
    $("c-diff").querySelectorAll<HTMLElement>("tr[data-id]").forEach((tr) =>
      tr.addEventListener("click", () => {
        const l = r.a.lines.find((x) => x.id === tr.dataset.id);
        if (l) this.mapA!.focusLine(l);
      }),
    );

    $("c-subdiff").innerHTML = r.substation_diff.length
      ? `<tr><th>Poste</th><th>A</th><th>B</th></tr>` + r.substation_diff
          .map((d) => `<tr><td>${esc(d.name)}</td><td>${securityChip(d.security_a)}</td><td>${securityChip(d.security_b)}</td></tr>`)
          .join("")
      : `<tr><td class="muted">Aucun changement de niveau de sécurité.</td></tr>`;
  }

  private mapCallbacks(): MapCallbacks {
    return {
      selectionInSidebar: true,
      onSub: (sub) => this.showSelection(`<h4>${esc(sub.name)}</h4><p>${esc(sub.kind)} · ${sub.lat.toFixed(5)}, ${sub.lon.toFixed(5)}</p>
        <p>Charge ${Number.isFinite(sub.load_mw) ? `${sub.load_mw.toFixed(1)} MW` : "indisponible"} · production ${Number.isFinite(sub.gen_mw) ? `${sub.gen_mw.toFixed(1)} MW` : "indisponible"}</p>`),
      onLine: (line) => this.showSelection(`<h4>${esc(line.name)}</h4><p>${esc(line.from_id)} ↔ ${esc(line.to_id)} · ${esc(line.status)}</p>
        <p>${Number.isFinite(line.length_km) ? `${line.length_km.toFixed(1)} km` : "Longueur indisponible"} · ${Number.isFinite(line.voltage_kv) ? `${line.voltage_kv} kV` : "Tension indisponible"} · ${Number.isFinite(line.capacity_mw) ? `${line.capacity_mw.toFixed(1)} MW` : "Capacité indisponible"}</p>`),
      onCluster: (content) => this.showSelection(content),
      onMapResult: (content) => this.showSelection(content),
    };
  }

  private showSelection(content: HTMLElement | string) {
    const box = $("compare-selected");
    box.classList.remove("muted");
    if (typeof content === "string") box.innerHTML = content;
    else box.replaceChildren(content);
  }

  setDates(a: string, b: string) {
    $<HTMLInputElement>("c-a").value = a;
    $<HTMLInputElement>("c-b").value = b;
    if (this.mapA) this.run();
  }
}
