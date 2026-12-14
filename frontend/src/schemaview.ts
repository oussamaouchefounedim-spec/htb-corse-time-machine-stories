/**
 * "Schéma & export" view: vector schema of the network at a date (with numbered constraints),
 * single-line diagram of any substation, and exports (SVG, PNG, Word report).
 * The date and the opened lines are taken from the Explorer when the tab is shown.
 */
import { api } from "./api";
import { esc, human, toast } from "./format";
import { concernedSubstations, download, htaBlock, htaSvg, networkSvg, posteSvg, svgToPng } from "./schema";
import type { NetworkState } from "./types";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stamp = (at: string) => at.replace(":", "h");

export class SchemaView {
  private state?: NetworkState;
  private out: string[] = [];
  private sub?: string;

  constructor(private source: () => { at: string; out: string[] }) {
    const view = $("view-schema");
    const bindPanel = (panelId: string, buttonId: string, viewClass: string, side: "left" | "right", label: string) => {
      const panel = $(panelId);
      const button = $<HTMLButtonElement>(buttonId);
      const setCollapsed = (collapsed: boolean) => {
        panel.classList.toggle("is-collapsed", collapsed);
        view.classList.toggle(viewClass, collapsed);
        button.setAttribute("aria-expanded", String(!collapsed));
        button.setAttribute("aria-label", `${collapsed ? "Déplier" : "Replier"} ${label}`);
        button.title = `${collapsed ? "Afficher" : "Replier"} ${label}`;
        button.textContent = collapsed ? (side === "left" ? "›" : "‹") : (side === "left" ? "‹" : "›");
      };
      if (window.matchMedia("(max-width: 760px)").matches) setCollapsed(true);
      button.addEventListener("click", () => setCollapsed(!panel.classList.contains("is-collapsed")));
    };
    bindPanel("schema-tools-sidebar", "schema-tools-toggle", "schema-tools-collapsed", "left", "les options du schéma");
    bindPanel("schema-sidebar", "schema-sidebar-toggle", "schema-sidebar-collapsed", "right", "la fiche du poste");
    $<HTMLInputElement>("s-at").addEventListener("change", () => this.load($<HTMLInputElement>("s-at").value));
    for (const id of ["s-labels", "s-flows", "s-cons"]) $(id).addEventListener("change", () => this.draw());
    $("s-sub").addEventListener("change", () => {
      this.sub = $<HTMLSelectElement>("s-sub").value;
      this.drawSub();
    });
    $("s-svg").addEventListener("click", () => this.exportNetwork("svg"));
    $("s-png").addEventListener("click", () => this.exportNetwork("png"));
    $("s-docx").addEventListener("click", () => this.exportDocx());
    $("s-sub-svg").addEventListener("click", () => this.exportSub("svg"));
    $("s-sub-png").addEventListener("click", () => this.exportSub("png"));
    $("s-canvas").addEventListener("click", (e) => {
      const g = (e.target as Element).closest("[data-sub]");
      if (g) {
        this.sub = g.getAttribute("data-sub")!;
        $<HTMLSelectElement>("s-sub").value = this.sub;
        this.drawSub();
      }
    });
  }

  show() {
    const { at, out } = this.source();
    this.out = out;
    $<HTMLInputElement>("s-at").value = at;
    this.load(at);
  }

  private async load(at: string) {
    try {
      this.state = await api.state(at, this.out);
    } catch (e) {
      return toast(`Erreur : ${(e as Error).message}`, true);
    }
    const st = this.state;
    $("s-info").innerHTML = `${st.is_forecast ? "Prévisionnel" : "Historique"} · ${esc(human(st.at))}${
      this.out.length ? ` · <b>${this.out.length} ligne(s) ouverte(s) en simulation</b>` : ""}`;
    const postes = st.substations.filter((s) => s.kind !== "interconnexion" && (s.active || s.kind !== "poste"));
    const concerned = concernedSubstations(st);
    if (!this.sub || !postes.some((p) => p.id === this.sub)) this.sub = concerned[0]?.id ?? postes[0]?.id;
    $("s-sub").innerHTML = postes
      .map((p) => `<option value="${esc(p.id)}" ${p.id === this.sub ? "selected" : ""}>${esc(p.name)}${concerned.includes(p) ? " ⚠" : ""}</option>`)
      .join("");
    this.draw();
    this.drawSub();
  }

  private opts() {
    return {
      labels: $<HTMLInputElement>("s-labels").checked,
      flows: $<HTMLInputElement>("s-flows").checked,
      constraints: $<HTMLInputElement>("s-cons").checked,
    };
  }

  private draw() {
    if (!this.state) return;
    const dark = document.documentElement.dataset.theme !== "light";
    $("s-canvas").innerHTML = networkSvg(this.state, { ...this.opts(), dark }).svg;
  }

  private drawSub() {
    const s = this.state?.substations.find((x) => x.id === this.sub);
    $("s-sub-svg-box").innerHTML = s ? posteSvg(s, this.state!).svg + htaBlock(s, this.state!) : "";
  }

  /** Files always use the "paper" look (white background), whatever the screen theme. */
  private async exportNetwork(kind: "svg" | "png") {
    if (!this.state) return;
    const d = networkSvg(this.state, { ...this.opts(), paper: true });
    const name = `schema_reseau_${stamp(this.state.at)}`;
    if (kind === "svg") download(new Blob([d.svg], { type: "image/svg+xml" }), `${name}.svg`);
    else download(await svgToPng(d.svg, d.width, d.height), `${name}.png`);
  }

  private async exportSub(kind: "svg" | "png") {
    const s = this.state?.substations.find((x) => x.id === this.sub);
    if (!s) return;
    const d = posteSvg(s, this.state!, { paper: true });
    const name = `schema_${s.id}_${stamp(this.state!.at)}`;
    if (kind === "svg") download(new Blob([d.svg], { type: "image/svg+xml" }), `${name}.svg`);
    else download(await svgToPng(d.svg, d.width, d.height), `${name}.png`);
  }

  /** Word report: network schema + constraints + schemas of the substations concerned. */
  private async exportDocx() {
    if (!this.state) return;
    const btn = $<HTMLButtonElement>("s-docx");
    btn.disabled = true;
    try {
      const st = this.state;
      const net = networkSvg(st, { ...this.opts(), paper: true });
      const pngs: Record<string, string> = {};
      for (const s of concernedSubstations(st)) {
        const d = posteSvg(s, st, { paper: true });
        pngs[s.id] = await svgToPng(d.svg, d.width, d.height);
        const h = htaSvg(s, st, { paper: true });     // isolated poste: its HTA (20 kV) takeover too
        if (h) pngs[`HTA:${s.id}`] = await svgToPng(h.svg, h.width, h.height);
      }
      const blob = await api.exportDocx(st.at, this.out, await svgToPng(net.svg, net.width, net.height), pngs);
      download(blob, `etat_reseau_${stamp(st.at)}.docx`);
      toast("Rapport Word généré");
    } catch (e) {
      toast(`Export impossible : ${(e as Error).message}`, true);
    } finally {
      btn.disabled = false;
    }
  }
}
