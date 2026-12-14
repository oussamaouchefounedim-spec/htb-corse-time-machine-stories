import { api } from "./api";
import type { DbEvent, ImportReport, Meta, RiskWindow } from "./types";
import { SECURITY_LABELS, esc, human, toMin, toast } from "./format";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const secLabel = (v: string) => SECURITY_LABELS[v as keyof typeof SECURITY_LABELS] ?? v;

export class Planning {
  private risks: RiskWindow[] = [];
  private loaded = false;
  /** jump to the explorer at a date, optionally focusing a substation */
  onGoto?: (at: string, subId?: string) => void;
  onImported?: () => void;

  constructor(private meta: Meta) {
    $<HTMLFormElement>("import-form").addEventListener("submit", (e) => {
      e.preventDefault();
      this.importFile();
    });
    const layout = $("planning-layout");
    const bindPanel = (panelId: string, buttonId: string, layoutClass: string, side: "left" | "right", label: string) => {
      const panel = $(panelId);
      const button = $<HTMLButtonElement>(buttonId);
      const setCollapsed = (collapsed: boolean) => {
        panel.classList.toggle("is-collapsed", collapsed);
        layout.classList.toggle(layoutClass, collapsed);
        button.setAttribute("aria-expanded", String(!collapsed));
        button.setAttribute("aria-label", `${collapsed ? "Déplier" : "Replier"} ${label}`);
        button.title = `${collapsed ? "Afficher" : "Replier"} ${label}`;
        button.textContent = collapsed ? (side === "left" ? "›" : "‹") : (side === "left" ? "‹" : "›");
      };
      if (window.matchMedia("(max-width: 760px)").matches) setCollapsed(true);
      button.addEventListener("click", () => setCollapsed(!panel.classList.contains("is-collapsed")));
    };
    bindPanel("planning-import-sidebar", "planning-import-toggle", "import-collapsed", "left", "le programme");
    bindPanel("planning-risks-sidebar", "planning-risks-toggle", "risks-collapsed", "right", "les risques");
  }

  show() {
    if (!this.loaded) this.load();
  }

  async load() {
    this.loaded = true;
    $("risks").innerHTML = `<span class="muted">Analyse des consignations en cours…</span>`;
    const [risks, events] = await Promise.all([api.risks(), api.events()]);
    this.risks = risks;
    this.renderRisks();
    this.renderGantt(events.filter((e) => e.source === "previsionnel"));
  }

  private renderRisks() {
    const nCrit = this.risks.filter((r) => r.severity === "critique").length;
    $("risk-count").textContent = `${this.risks.length} période(s) à risque · ${nCrit} critique(s)`;
    if (!this.risks.length) {
      $("risks").innerHTML = `<p class="ok">✓ Aucun conflit : le programme préserve la sécurité de tous les postes.</p>`;
      return;
    }
    $("risks").innerHTML = this.risks.map((r, i) => `
      <div class="risk sev-${r.severity}">
        <div class="risk-head">
          <span class="sev">${r.severity === "critique" ? "CRITIQUE" : "ALERTE"}</span>
          <b>${human(r.start)} → ${human(r.end)}</b>
          <button data-goto="${i}">Voir sur la carte</button>
        </div>
        <ul>${r.issues.map((x) => `<li><b>${esc(x.name)}</b> : ${esc(secLabel(x.before))} → <span class="after">${esc(secLabel(x.after))}</span></li>`).join("")}</ul>
        <div class="works">${r.works.map((w) => `
          <div class="work"><code>${esc(w.work_ref)}</code> ${esc(w.line_name)} <span class="muted">— ${esc(w.cause)}</span>
            <button data-suggest="${esc(w.work_ref)}" data-i="${i}">Proposer un décalage</button></div>`).join("")}
        </div>
        <p class="advice">💡 ${esc(r.advice)}</p>
        <div class="suggest-out" id="sugg-${i}"></div>
      </div>`).join("");

    $("risks").querySelectorAll<HTMLElement>("[data-goto]").forEach((b) =>
      b.addEventListener("click", () => {
        const r = this.risks[Number(b.dataset.goto)];
        const sub = r.issues.find((x) => x.type === "poste");
        this.onGoto?.(r.start, sub?.id);
      }),
    );
    $("risks").querySelectorAll<HTMLButtonElement>("[data-suggest]").forEach((b) =>
      b.addEventListener("click", async () => {
        const out = $(`sugg-${b.dataset.i}`);
        b.disabled = true;
        out.innerHTML = `<span class="muted">Recherche d'une fenêtre sans conflit pour ${esc(b.dataset.suggest)}…</span>`;
        try {
          const s = await api.suggest(b.dataset.suggest!);
          out.innerHTML = s.suggestions.length
            ? `<b>${esc(s.work_ref)}</b> sans conflit si décalé de : ` + s.suggestions
                .map((x) => `<span class="pill">${x.shift_days > 0 ? "+" : ""}${x.shift_days} j (${human(x.start, false)})</span>`)
                .join(" ")
            : `<span class="muted">Aucune date sans conflit à ±45 jours : risque structurel (poste alimenté en antenne → prévoir un moyen de secours) ou décaler un autre chantier.</span>`;
        } catch (e) {
          out.textContent = (e as Error).message;
        } finally {
          b.disabled = false;
        }
      }),
    );
  }

  private renderGantt(works: DbEvent[]) {
    const el = $("gantt");
    if (!works.length) {
      el.innerHTML = `<p class="muted">Aucun programme importé.</p>`;
      return;
    }
    const t0 = Math.min(toMin(this.meta.now), ...works.map((w) => toMin(w.start_ts)));
    const t1 = Math.max(...works.map((w) => toMin(w.end_ts)));
    const pct = (s: string) => ((toMin(s) - t0) / (t1 - t0)) * 100;

    // quarter ticks
    const ticks: string[] = [];
    const d = new Date(t0 * 60000);
    d.setDate(1);
    d.setMonth(Math.floor(d.getMonth() / 3) * 3 + 3);
    while (d.getTime() / 60000 < t1) {
      const p = ((d.getTime() / 60000 - t0) / (t1 - t0)) * 100;
      ticks.push(`<div class="tick" style="left:${p}%"><span>${d.toLocaleDateString("fr-FR", { month: "short", year: "numeric" })}</span></div>`);
      d.setMonth(d.getMonth() + 3);
    }
    const bands = this.risks.map((r) => `<div class="band ${r.severity}" style="left:${pct(r.start)}%;width:max(3px, ${pct(r.end) - pct(r.start)}%)" title="${esc(r.issues.map((i) => i.name).join(", "))}"></div>`).join("");
    const sorted = [...works].sort((a, b) => a.start_ts.localeCompare(b.start_ts));
    const rows = sorted.map((w) => `
      <div class="g-row">
        <div class="g-label" title="${esc(w.cause)}"><code>${esc(w.work_ref ?? "")}</code> ${esc(w.line_id)}</div>
        <div class="g-track"><div class="g-bar ${w.regime}" data-t="${w.start_ts}" style="left:${pct(w.start_ts)}%;width:max(4px, ${pct(w.end_ts) - pct(w.start_ts)}%)"
          title="${esc(w.work_ref)} · ${esc(w.cause)}&#10;${human(w.start_ts)} → ${human(w.end_ts)} (${esc(w.regime)})"></div></div>
      </div>`).join("");
    el.innerHTML = `<div class="g-wrap"><div class="g-head"><div class="g-label"></div><div class="g-track">${ticks.join("")}</div></div>
      <div class="g-body"><div class="g-bands"><div class="g-label"></div><div class="g-track">${bands}</div></div>${rows}</div></div>
      <p class="muted small">Bandes rouges / orange : périodes de conflit détectées. Cliquer sur une barre pour voir le réseau à cette date.</p>`;
    el.querySelectorAll<HTMLElement>(".g-bar").forEach((b) => b.addEventListener("click", () => this.onGoto?.(b.dataset.t!)));
  }

  private async importFile() {
    const input = $<HTMLInputElement>("import-file");
    const file = input.files?.[0];
    if (!file) return toast("Choisissez un fichier CSV ou XLSX", true);
    let rep: ImportReport;
    try {
      rep = await api.importFile(file, $<HTMLInputElement>("import-replace").checked);
    } catch (e) {
      return toast(`Import refusé : ${(e as Error).message}`, true);
    }
    const list = (items: ImportReport["errors"], cls: string) =>
      items.map((x) => `<li class="${cls}">${x.row ? `Ligne ${x.row} : ` : ""}${esc(x.message)}</li>`).join("");
    $("import-report").innerHTML = `
      <p><b>${rep.rows_ok}</b> travaux importés · <b>${rep.rows_error}</b> rejetés${rep.replaced ? " · programme remplacé" : ""}</p>
      <ul class="list">${list(rep.errors, "al-critique")}${list(rep.warnings, "al-alerte")}</ul>`;
    toast(`${rep.rows_ok} travaux importés`);
    if (rep.rows_ok) {
      await this.load();
      this.onImported?.();
    }
  }
}
