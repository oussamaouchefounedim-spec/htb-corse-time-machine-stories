/**
 * « Prévision et optimisation du réseau » (Simulation tab, POST /api/forecast/plan): over a period of at most one
 * year, a week-by-week timeline of the reference network (works and commissionings already programmed) and of the
 * best tested configuration of bouclages. Planning aid only: not real time, no control of the real network.
 *
 * Clicking a week puts the Simulation map at the most constraining instant of that week, with the reference network
 * or the recommended configuration (toggle). It never changes the reference network, the planning or the saved
 * strategies: the host only shows the configuration as the current Simulation trial.
 */
import { api } from "./api";
import { esc, human, toast } from "./format";
import type { ScenarioSummary, WeekPlan, WeekPlanWeek, WeekStatus } from "./types";

export interface WeekPlanHost {
  /** Date the Simulation map shows ("YYYY-MM-DDTHH:MM"): default start of the period. */
  at: () => string;
  /** Show `out` on the Simulation map at `at` (exact instant), without touching the saved strategies. */
  show: (out: string[], at: string) => void;
}

const ST: Record<WeekStatus, { cls: string; icon: string }> = {
  ok: { cls: "st-ok", icon: "✓" },
  change: { cls: "st-change", icon: "⇄" },
  none: { cls: "st-none", icon: "✕" },
};
const ROWS: { key: keyof ScenarioSummary; label: string; unit?: string }[] = [
  { key: "postes_non_alimentes", label: "Postes non alimentés" },
  { key: "hta_deficit_mw", label: "Déficit de reprise HTA", unit: " MW" },
  { key: "shed_mw", label: "Puissance non desservie", unit: " MW" },
  { key: "overloads", label: "Surcharges" },
  { key: "postes_n1_fragiles", label: "Postes en N-1 non garanti" },
  { key: "max_loading_pct", label: "Ligne la plus chargée", unit: " %" },
];
const MAX_DAYS = 366;
const N1_NOTE = "Non coloré : un poste réalimenté par une seule ligne entre dans le compte N-1 (le chiffre monte, mais c'est mieux).";

const day = (ts: string) => ts.slice(0, 10);
const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T12:00`);
  x.setDate(x.getDate() + n);
  return x.toISOString().slice(0, 10);
};
const short = (ts: string) => `${ts.slice(8, 10)}/${ts.slice(5, 7)}`;
const val = (v: unknown, unit = "") => (v == null ? "—" : `${v}${unit}`);

export class WeekPlanPanel {
  private el: HTMLElement | null = null;
  private plan: WeekPlan | null = null;
  private current: WeekPlanWeek | null = null;
  private showReco = true;
  private busy = false;

  constructor(private host: WeekPlanHost) {}

  get open() {
    return !!this.el;
  }

  toggle() {
    if (this.el) this.close();
    else this.show();
  }

  close() {
    this.el?.remove();
    this.el = null;
    document.removeEventListener("keydown", this.onKey);
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !(e.target instanceof HTMLInputElement)) this.close();
  };

  private show() {
    const start = this.plan ? day(this.plan.start) : day(this.host.at());
    const end = this.plan ? addDays(day(this.plan.end), -1) : addDays(start, 7 * 13 - 1);
    const el = document.createElement("aside");
    el.className = "wp-dock";
    el.setAttribute("aria-label", "Prévision et optimisation du réseau");
    el.innerHTML = `
      <div class="wp-head">
        <h2>📈 Prévision et optimisation du réseau</h2>
        <button class="wp-x" title="Fermer (Échap)">✕</button>
      </div>
      <p class="small muted wp-intro">Semaine par semaine : le réseau de référence (travaux et mises en service programmés)
        et la <b>meilleure configuration testée</b> des bouclages. Aide à la planification : ni temps réel, ni pilotage du
        réseau ; rien n'est écrit, les stratégies enregistrées ne changent pas.</p>
      <form class="wp-form">
        <label>Du <input type="date" name="start" required value="${esc(start)}" /></label>
        <label>au <input type="date" name="end" required value="${esc(end)}" /></label>
        <button type="submit" class="primary">Lancer le calcul</button>
      </form>
      <div class="wp-out"></div>`;
    document.body.appendChild(el);
    this.el = el;
    document.addEventListener("keydown", this.onKey);
    el.querySelector(".wp-x")!.addEventListener("click", () => this.close());
    const form = el.querySelector<HTMLFormElement>(".wp-form")!;
    const s = form.elements.namedItem("start") as HTMLInputElement;
    const e = form.elements.namedItem("end") as HTMLInputElement;
    const bound = () => {
      e.min = s.value;
      e.max = s.value ? addDays(s.value, MAX_DAYS - 1) : "";
    };
    s.addEventListener("change", bound);
    bound();
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void this.run(s.value, e.value);
    });
    if (this.plan) this.render();
  }

  private async run(start: string, end: string) {
    if (this.busy || !this.el) return;
    if (!start || !end || end < start) return toast("Choisissez une date de fin après la date de début.", true);
    if (end > addDays(start, MAX_DAYS - 1)) return toast("Période limitée à un an.", true);
    this.busy = true;
    const out = this.el.querySelector<HTMLElement>(".wp-out")!;
    const btn = this.el.querySelector<HTMLButtonElement>(".wp-form button")!;
    btn.disabled = true;
    btn.textContent = "Calcul en cours…";
    out.innerHTML = `<p class="small muted wp-wait">Évaluation de chaque semaine : pointe journalière et chaque changement du réseau
      (début et fin des travaux, fenêtres journalières, mises en service), puis des configurations de bouclages…</p>`;
    try {
      this.plan = await api.forecastPlan(start, end);
      this.current = null;
      this.render();
      const first = this.plan.weeks.find((w) => w.status !== "ok") ?? this.plan.weeks[0];
      if (first) this.select(first.week);
    } catch (err) {
      out.innerHTML = "";
      toast(`Calcul impossible : ${(err as Error).message}`, true);
    } finally {
      this.busy = false;
      btn.disabled = false;
      btn.textContent = "Lancer le calcul";
    }
  }

  private render() {
    const p = this.plan;
    if (!p || !this.el) return;
    const out = this.el.querySelector<HTMLElement>(".wp-out")!;
    const crit = p.first_critical;
    out.innerHTML = `
      <div class="wp-summary small">
        <b>${p.weeks.length}</b> semaine(s) ·
        <span class="st-ok-t">${p.counts.ok} sans changement</span> ·
        <span class="st-change-t">${p.counts.change} changement(s) recommandé(s)</span> ·
        <span class="st-none-t">${p.counts.none} sans amélioration trouvée</span>
        <span class="muted"> · calcul en ${p.duration_s} s (${p.evaluations} évaluations)</span>
      </div>
      ${crit ? `<p class="small wp-first">⚠ Premier problème critique : <b>${esc(crit.title)}</b> le ${esc(human(crit.at))} — ${esc(crit.message)}</p>` : ""}
      <div class="wp-frise" role="list">${p.weeks.map((w) => {
        const crits = w.risks.filter((r) => r.serious).length;
        return `<button role="listitem" class="wp-wk ${ST[w.status].cls}" data-week="${esc(w.week)}"
          title="${esc(`${w.week} · du ${human(w.start, false)} : ${p.labels[w.status]}${crits ? ` · ${crits} problème(s) critique(s)` : ""}`)}">
          <b>${esc(w.week.slice(5))}</b><small>${esc(short(w.start))}</small>${crits ? `<i>⚠${crits}</i>` : ""}</button>`;
      }).join("")}</div>
      <div class="wp-legend small">${(Object.keys(ST) as WeekStatus[]).map((k) =>
        `<span><i class="wp-dot ${ST[k].cls}"></i>${esc(p.labels[k])}</span>`).join("")}<span>⚠ problème critique dans la semaine (poste coupé, délestage, surcharge…)</span></div>
      <div class="wp-detail"></div>
      <details class="wp-method small"><summary>Méthode et limites</summary><ul>
        <li><b>Demande</b> : ${esc(p.method.demand)}.</li>
        <li><b>Instants évalués</b> : ${esc(p.method.instants)}.</li>
        <li><b>Transits</b> : ${esc(p.method.transits)}.</li>
        <li><b>Variantes</b> : ${esc(p.method.variants)}.</li>
        <li><b>Classement</b> : ${esc(p.method.ranking)}.</li>
        <li>Une amélioration à la pointe ne compense jamais une nouvelle contrainte critique à un autre instant de la semaine.</li>
      </ul></details>`;
    out.querySelectorAll<HTMLButtonElement>(".wp-wk").forEach((b) => b.addEventListener("click", () => this.select(b.dataset.week!)));
    if (this.current) this.select(this.current.week, false);
  }

  private select(week: string, apply = true) {
    const w = this.plan?.weeks.find((x) => x.week === week);
    if (!w || !this.el) return;
    this.current = w;
    this.el.querySelectorAll(".wp-wk").forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.week === week));
    const reco = !!w.recommended;
    if (!reco) this.showReco = false;
    else if (apply) this.showReco = true;
    this.renderDetail();
    if (apply) this.applyMap();
  }

  private applyMap() {
    const w = this.current;
    if (!w) return;
    this.host.show(this.showReco && w.recommended ? w.config : [], w.map_at);
  }

  private renderDetail() {
    const w = this.current!;
    const p = this.plan!;
    const box = this.el!.querySelector<HTMLElement>(".wp-detail")!;
    const r = w.recommended;
    const table = r ? `<table class="rv-table wp-figs"><thead><tr><th>Au ${esc(w.worst_label)}</th><th>Référence</th><th>Recommandée</th></tr></thead>
        <tbody>${ROWS.map((x) => {
          const a = w.reference[x.key], b = r.after[x.key];
          // lower is better; N-1 not coloured when postes are cut or fed again (a poste fed again by one line joins it)
          const neutral = x.key === "postes_n1_fragiles" && w.reference.postes_non_alimentes !== r.after.postes_non_alimentes;
          const cls = neutral || a === b || a == null || b == null ? "" : (b as number) < (a as number) ? "ok" : "bad";
          return `<tr><td>${x.label}</td><td>${val(a, x.unit)}</td><td class="${cls}"${neutral ? ` title="${N1_NOTE}"` : ""}>${val(b, x.unit)}</td></tr>`;
        }).join("")}</tbody></table>`
      : `<table class="rv-table wp-figs"><tbody>${ROWS.map((x) => `<tr><td>${x.label}</td><td>${val(w.reference[x.key], x.unit)}</td></tr>`).join("")}</tbody></table>`;
    box.innerHTML = `
      <div class="wp-week ${ST[w.status].cls}">
        <header><b>Semaine ${esc(w.week)}</b> <span class="wp-badge ${ST[w.status].cls}">${ST[w.status].icon} ${esc(p.labels[w.status])}</span></header>
        <p class="small muted">Du ${esc(human(w.start))} au ${esc(human(w.end))} · ${w.instants} instant(s) étudié(s),
          ${w.evaluated} réseau(x) distinct(s)${w.variants_tested ? ` · ${w.variants_tested} configuration(s) testée(s) + « aucun changement »` : ""}</p>
        <p class="small">Instant le plus contraignant : <b>${esc(w.worst_label)}</b> (la carte s'y place).</p>
        <div class="wp-toggle" role="group" aria-label="Réseau affiché">
          <button data-show="ref" class="${!this.showReco ? "active" : ""}">Réseau de référence</button>
          <button data-show="reco" class="${this.showReco ? "active" : ""}" ${r ? "" : "disabled title=\"Pas de configuration recommandée cette semaine\""}>Configuration recommandée</button>
        </div>
        ${r ? `<h4>Changements simulés</h4>
          <ul class="small">${r.labels.map((l) => `<li><b>${esc(l)}</b> — du ${esc(human(r.effective_from))} au ${esc(human(r.effective_until))}</li>`).join("")}</ul>
          <p class="small muted">Nécessaire dès le ${esc(r.first_needed_label)}.</p>` : ""}
        ${w.changes.length ? `<h4>Par rapport à la semaine précédente</h4>
          <ul class="small">${w.changes.map((c) => `<li>${c.kind === "rouvrir" ? "↺" : "⇄"} ${esc(c.label)} — à partir du ${esc(human(c.at))}</li>`).join("")}</ul>` : ""}
        <h4>Indicateurs avant / après</h4>${table}
        <h4>Raison</h4><p class="small">${esc(w.reason)}</p>
        ${r && r.reasons.length ? `<ul class="small">${r.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        <h4>Risques de la semaine (réseau de référence)</h4>
        ${w.risks.length ? `<ul class="small wp-risks">${w.risks.map((x) => `<li class="lvl-${esc(x.level)}"><b>${esc(x.title)}</b> · ${esc(human(x.at))}<br><span class="muted">${esc(x.message)}</span></li>`).join("")}</ul>`
          : `<p class="small muted">Aucun risque identifié.</p>`}
        ${w.rejected.length ? `<h4>Configurations écartées</h4><ul class="small">${w.rejected.map((x) =>
          `<li>${esc(x.labels.join(" + "))} : <span class="muted">${esc(x.why)}</span></li>`).join("")}</ul>` : ""}
        <p class="small muted">Meilleure configuration testée, pas un optimum global. La décision reste à l'opérateur.</p>
      </div>`;
    box.querySelectorAll<HTMLButtonElement>(".wp-toggle button").forEach((b) => b.addEventListener("click", () => {
      this.showReco = b.dataset.show === "reco";
      this.renderDetail();
      this.applyMap();
    }));
  }
}
