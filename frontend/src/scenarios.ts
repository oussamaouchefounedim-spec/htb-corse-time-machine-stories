/**
 * Strategies of the Simulation tab: the mini table under the map.
 *
 * A strategy = a name + an instant + the changes simulated (`out` ids: line opened, "BUS:<poste>",
 * "TR:<poste>:<tr>", "CLOSE:<bouclage>"). Strategies are kept in this browser (localStorage) and are
 * never written in the database. Selecting a row shows it on the map; changing the map marks it
 * "non enregistré" until "Enregistrer l'état". The figures of the table come from POST
 * /api/scenarios/compare at the date shown (same instant for all, DC estimate, read only); ★ only when
 * one strategy is strictly better than the others. "Proposer une stratégie" asks the server for manoeuvres
 * (POST /api/strategies/propose, graph search, plus the AI when the server has a key: every AI strategy is
 * verified by the simulator) and creates a draft "Proposition graphe" or "Proposition IA", with a report.
 * At most one strategy is retained (decision support: nothing is applied to the network).
 */
import { api } from "./api";
import { esc, flowTable, human, mw, toast } from "./format";
import { openReview } from "./review";
import { networkSvg } from "./schema";
import type { AppConfig, Proposal, Scenario, ScenarioComparison, ScenarioSummary } from "./types";

const STORE = "htb-scenarios";
const CONFIRMED = "htb-scenario-confirmed";
const SELECTED = "htb-strategy-selected";

interface Host {
  at: () => string;
  simulated: () => string[];
  /** Show these changes on the map (and move to this instant). */
  apply: (out: string[], at?: string) => void;
  label: (id: string) => string;
  /** Show a Contre-expertise finding on the map (its first poste, else its first line). */
  locate?: (lines: string[], subs: string[]) => void;
}

/** Rows of the comparison table: label, formatter, and whether a lower value is better. */
const ROWS: { key: keyof ScenarioSummary; label: string; fmt: (v: number | null) => string; lower: boolean }[] = [
  { key: "postes_non_alimentes", label: "Postes non alimentés", fmt: (v) => String(v ?? 0), lower: true },
  { key: "hta_deficit_mw", label: "Déficit de reprise HTA", fmt: (v) => mw(v ?? 0, 1), lower: true },
  { key: "shed_mw", label: "Puissance non desservie", fmt: (v) => mw(v ?? 0, 1), lower: true },
  { key: "overloads", label: "Surcharges", fmt: (v) => String(v ?? 0), lower: true },
  { key: "postes_n1_fragiles", label: "Postes en N-1 non garanti", fmt: (v) => String(v ?? 0), lower: true },
  { key: "robustesse", label: "Robustesse N-1", fmt: (v) => `${v ?? 0} %`, lower: false },
  { key: "max_loading_pct", label: "Ligne la plus chargée", fmt: (v) => (v == null ? "—" : `${v} %`), lower: true },
  { key: "critical_constraints", label: "Contraintes critiques", fmt: (v) => String(v ?? 0), lower: true },
];

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
/** Instant of a strategy (older entries only have created_at, which held the date shown when saved). */
const instant = (s: Scenario) => s.at ?? s.created_at;

/** N-1 count is not coloured when postes are cut or restored: a cut poste leaves the "fragile" count (fewer, but worse),
 * a poste re-fed by one line joins it (more, but better). */
const N1_NOTE = "Non coloré : des postes sont coupés ou réalimentés. Un poste coupé sort du compte N-1 (le chiffre baisse mais c'est pire) ; un poste réalimenté par une seule ligne y entre (le chiffre monte mais c'est mieux).";

export class StrategyBoard {
  private list: Scenario[];
  private confirmed: string | null;
  private selected: string | null;
  /** Automatic comparison at the date shown, and what it was computed for. */
  private figures?: ScenarioComparison;
  private figuresKey = "";
  private timer?: number;
  private modal?: HTMLElement;
  private last?: { cmp: ScenarioComparison; svgs: Record<string, string> };
  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") this.closeModal();
  };

  constructor(private readonly box: HTMLElement, private readonly host: Host, private readonly max: number,
    private readonly ai: AppConfig["ai"] = { enabled: false, model: "", provider: "" }) {
    this.list = this.read();
    const ids = new Set(this.list.map((s) => s.id));
    this.confirmed = localStorage.getItem(CONFIRMED);
    if (this.confirmed && !ids.has(this.confirmed)) this.confirmed = null;
    this.selected = localStorage.getItem(SELECTED);
    if (this.selected && !ids.has(this.selected)) this.selected = null;
  }

  private read(): Scenario[] {
    try {
      const v = JSON.parse(localStorage.getItem(STORE) ?? "[]");
      return Array.isArray(v) ? v.filter((s) => s && typeof s.id === "string" && Array.isArray(s.out)) : [];
    } catch {
      return [];
    }
  }

  private save() {
    localStorage.setItem(STORE, JSON.stringify(this.list));
    for (const [k, v] of [[CONFIRMED, this.confirmed], [SELECTED, this.selected]] as const)
      if (v) localStorage.setItem(k, v);
      else localStorage.removeItem(k);
  }

  /** "Stratégie A", "Stratégie B"… (first free letter), or "<base> 2", "<base> 3"… */
  private freeName(base?: string): string {
    const names = new Set(this.list.map((s) => s.name));
    if (base) {
      let i = 1;
      while (names.has(i === 1 ? base : `${base} ${i}`)) i++;
      return i === 1 ? base : `${base} ${i}`;
    }
    for (let i = 0; ; i++) {
      const n = `Stratégie ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) + 1 : ""}`;
      if (!names.has(n)) return n;
    }
  }

  private create(name: string, out: string[], at: string): Scenario | null {
    if (this.list.length >= this.max) {
      toast(`Au plus ${this.max} stratégies : supprimez-en une.`, true);
      return null;
    }
    const s: Scenario = { id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, name, out: [...out], created_at: at, at };
    this.list.push(s);
    this.selected = s.id;
    this.save();
    return s;
  }

  /** The strategy marked « Retenue » (shown in the Explorer on demand), if any. */
  get retained(): Scenario | null {
    return this.list.find((s) => s.id === this.confirmed) ?? null;
  }

  /** The strategy under study: the one selected in the table, else the retained one (null if none). */
  get current(): (Scenario & { at: string }) | null {
    const s = this.list.find((x) => x.id === this.selected) ?? this.retained;
    return s ? { ...s, at: instant(s) } : null;
  }

  /** A new trial (opened from the Explorer or a shared link): no strategy selected, "Enregistrer" creates one. */
  detach() {
    this.selected = null;
    this.save();
  }

  /** Called by the map view after each load in Simulation. */
  render() {
    const at = this.host.at();
    const sim = this.host.simulated();
    const sel = this.list.find((s) => s.id === this.selected);
    const dirty = sel ? !sameSet(sel.out, sim) : false;
    const fig = this.figures && this.figures.at === at ? this.figures : undefined;
    const byId = new Map(fig?.scenarios.map((s) => [s.id, s.summary]) ?? []);
    const best = this.list.length >= 2 ? fig?.best_id : null;
    const n = (v: number | undefined) => (v == null ? `<span class="muted">…</span>` : String(v));
    const kpis = (sm?: ScenarioSummary) => `<td class="num">${n(sm?.postes_non_alimentes)}</td><td class="num">${n(sm?.overloads)}</td><td class="num">${n(sm?.postes_n1_fragiles)}</td>`;
    this.box.innerHTML = `
      <div class="strat-bar">
        <div><b>Stratégies</b> <span class="small muted">hypothèses gardées dans ce navigateur · rien n'est écrit dans la base ·
          indicateurs au ${esc(human(at))}</span></div>
        <div class="row">
          <button data-do="new" title="Nouvelle stratégie vide (réseau de la date)">Nouvelle</button>
          <button data-do="save" class="primary" title="${sel ? `Remplace « ${esc(sel.name)} » par la carte actuelle` : "Crée une stratégie avec la carte actuelle"}">Enregistrer l'état</button>
          <button data-do="dup" ${sel ? "" : "disabled"}>Dupliquer</button>
          <button data-do="del" class="btn-del" ${sel ? "" : "disabled"}>Supprimer</button>
          <button data-do="compare" ${this.list.length ? "" : "disabled"}>Comparer</button>
          <button data-do="propose" class="propose" title="${this.ai.enabled
            ? `L'IA (${esc(this.ai.model)} via ${esc(this.ai.provider)}) propose des manœuvres, le simulateur vérifie chacune avec les mêmes règles que la recherche sur le graphe. Rien n'est écrit.`
            : "Cherche des manœuvres (fermer un bouclage, refermer un ouvrage simulé) qui améliorent l'état. Rien n'est écrit."}">Proposer une stratégie${this.ai.enabled ? " (IA)" : ""}</button>
        </div>
      </div>
      ${this.list.length ? `<table class="strat-table">
        <thead><tr><th>Nom</th><th>Instant</th><th>Ouvrages modifiés</th><th>Postes non alim.</th><th>Surcharges</th><th>N-1 fragile</th><th>Statut</th><th></th></tr></thead>
        <tbody>
          <tr class="strat-ref"><td>Réseau de la date <small class="muted">(référence)</small></td><td>${esc(human(at))}</td><td class="muted small">aucun</td>
            ${kpis(fig?.reference)}<td class="muted small">—</td><td></td></tr>
          ${this.list.map((s) => `<tr class="strat ${s.id === this.selected ? "selected" : ""} ${s.id === this.confirmed ? "retained" : ""}" data-id="${esc(s.id)}"${
            s.note ? ` title="${esc(s.note)}"` : ""}>
            <td><input class="strat-name" maxlength="60" value="${esc(s.name)}" title="Renommer" />${s.id === best ? ` <span class="scen-best" title="Meilleur score à cette date : postes coupés, puis déficit HTA, puis MW non desservis, puis surcharges, puis N-1">★</span>` : ""}</td>
            <td class="small">${esc(human(instant(s)))}</td>
            <td class="small">${s.out.length ? s.out.map((id) => esc(this.host.label(id))).join(" · ") : `<span class="muted">aucun</span>`}</td>
            ${kpis(byId.get(s.id))}
            <td>${s.id === this.confirmed ? `<span class="scen-badge">✓ Retenue</span>` : `<span class="muted small">Brouillon</span>`}${
              s.id === this.selected ? (dirty ? ` <span class="unsaved" title="La carte a changé depuis l'enregistrement">non enregistré</span>` : ` <span class="scen-shown">affichée</span>`) : ""}</td>
            <td class="strat-acts"><button data-act="review" class="btn-review" title="Contre-expertise : ce qui pourrait rendre la conclusion de cette stratégie moins fiable (tests de robustesse, mesures, hypothèses, météo)"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg></button>
              <button data-act="confirm">${s.id === this.confirmed ? "Annuler" : "Retenir"}</button>
              <button data-act="del" class="btn-del" title="Supprimer">✕</button></td></tr>`).join("")}
        </tbody></table>`
        : `<p class="small muted">Aucune stratégie : modifiez la carte (ouvrir une ligne, consigner un jeu de barres, fermer un bouclage)
            puis « Enregistrer l'état », ou cliquez sur « Proposer une stratégie ».</p>`}`;

    this.box.querySelectorAll<HTMLButtonElement>("button[data-do]").forEach((b) => b.addEventListener("click", () => this.run(b.dataset.do!, b)));
    this.box.querySelectorAll<HTMLElement>("tr.strat").forEach((tr) => {
      const id = tr.dataset.id!;
      tr.addEventListener("click", (e) => {
        if (!(e.target as HTMLElement).closest("button, input")) this.select(id);
      });
      tr.querySelector<HTMLInputElement>(".strat-name")!.addEventListener("change", (e) => this.rename(id, (e.target as HTMLInputElement).value));
      tr.querySelectorAll<HTMLButtonElement>("button[data-act]").forEach((b) => b.addEventListener("click", () => {
        const s = this.list.find((x) => x.id === id);
        if (b.dataset.act === "review") {
          if (s) void openReview(instant(s), s.name, s.out, { origin: s.id === this.confirmed ? "stratégie retenue" : "tableau des stratégies",
            locate: (f) => f && this.host.locate?.(f.line_ids, f.substation_ids) });
        } else if (b.dataset.act === "del") this.remove(id);
        else this.confirm(id);
      }));
    });
    this.scheduleFigures();
  }

  /** Automatic comparison (debounced) when the strategies or the date change. */
  private scheduleFigures() {
    const at = this.host.at();
    const key = JSON.stringify([at, this.list.map((s) => [s.id, s.out])]);
    if (key === this.figuresKey || !this.list.length) return;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(async () => {
      try {
        const r = await api.compareScenarios(at, this.list);
        if (at !== this.host.at()) return;
        this.figures = r;
        this.figuresKey = key;
        this.render();
      } catch {
        this.figuresKey = key;          // do not retry in a loop; "Comparer" shows the error
      }
    }, 400);
  }

  private select(id: string) {
    const s = this.list.find((x) => x.id === id);
    if (!s) return;
    this.selected = id;
    this.save();
    this.host.apply(s.out, instant(s));
  }

  private rename(id: string, name: string) {
    const s = this.list.find((x) => x.id === id);
    if (!s || !name.trim()) return this.render();
    s.name = name.trim().slice(0, 60);
    this.save();
  }

  private async run(action: string, btn: HTMLButtonElement) {
    const at = this.host.at();
    const sim = this.host.simulated();
    const sel = this.list.find((s) => s.id === this.selected);
    if (action === "new") {
      const s = this.create(this.freeName(), [], at);
      if (s) this.host.apply([], at);
    } else if (action === "save") {
      if (!sim.length && !(sel && sel.out.length)) {
        return toast("Rien à enregistrer : modifiez d'abord la carte (ouvrir une ligne, consigner un poste, fermer un bouclage).", true);
      }
      if (sel) {
        sel.out = [...sim];
        sel.at = at;
        this.save();
        toast(`« ${sel.name} » enregistrée`);
      } else {
        const s = this.create(this.freeName(), sim, at);
        if (s) toast(`« ${s.name} » enregistrée`);
      }
      this.render();
    } else if (action === "dup" && sel) {
      const s = this.create(this.freeName(`${sel.name} (copie)`), sel.out, instant(sel));
      if (s) this.host.apply(s.out, instant(s));
    } else if (action === "del" && sel) {
      this.remove(sel.id);
    } else if (action === "compare") {
      this.compare();
    } else if (action === "propose") {
      btn.disabled = true;
      const label = btn.textContent;
      if (this.ai.enabled) btn.textContent = "⏳ L'IA cherche…";
      try {
        const r = await api.propose(at, sim, this.ai.enabled);
        let s: Scenario | null = null;
        if (r.ok) {
          s = this.create(this.freeName(r.name), r.out, at);
          if (s) {
            s.note = r.rationale ?? r.reasons.join(" · ");
            this.save();
            this.host.apply(s.out, at);
          }
        }
        if (r.ai) this.showProposal(r, s);
        else toast(r.ok && s ? `« ${s.name} » : ${r.reasons.slice(0, 3).join(" · ")}` : r.reasons[0] ?? "Pas de proposition.");
      } catch (e) {
        toast(`Proposition impossible : ${(e as Error).message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    }
  }

  /** Delete with a short fade; the map is emptied when it showed this strategy. */
  private remove(id: string) {
    const row = this.box.querySelector<HTMLElement>(`tr.strat[data-id="${CSS.escape(id)}"]`);
    row?.classList.add("removing");
    window.setTimeout(() => {
      const wasSelected = this.selected === id;
      this.list = this.list.filter((x) => x.id !== id);
      if (this.confirmed === id) this.confirmed = null;
      if (wasSelected) this.selected = null;
      this.save();
      this.closeModal();
      if (wasSelected) this.host.apply([]);
      else this.render();
    }, 220);
  }

  /** At most one strategy retained; retaining the retained one again cancels it. */
  private confirm(id: string) {
    this.confirmed = this.confirmed === id ? null : id;
    this.save();
    this.render();
    const s = this.list.find((x) => x.id === id)!;
    toast(this.confirmed ? `« ${s.name} » est la stratégie retenue (aide à la décision, rien n'est appliqué).` : "Plus aucune stratégie retenue.");
    if (this.modal && this.last) this.renderModal(this.last);
  }

  private async compare() {
    if (!this.list.length) return;
    const at = this.host.at();
    try {
      const dark = document.documentElement.dataset.theme !== "light";
      const [cmp, ref, ...states] = await Promise.all([
        api.compareScenarios(at, this.list),
        api.state(at, []),
        ...this.list.map((s) => api.state(at, s.out)),
      ]);
      const svg = (st: typeof ref) => networkSvg(st, { constraints: false, labels: false, dark }).svg;
      const svgs: Record<string, string> = { ref: svg(ref) };
      this.list.forEach((s, i) => (svgs[s.id] = svg(states[i])));
      this.last = { cmp, svgs };
      this.renderModal(this.last);
    } catch (e) {
      toast(`Comparaison impossible : ${(e as Error).message}`, true);
    }
  }

  /** Report of a proposal made with the AI: what was kept, the AI analysis, the verdict of the simulator on each AI strategy. */
  private showProposal(r: Proposal, created: Scenario | null) {
    this.closeModal();
    const m = document.createElement("div");
    m.className = "modal";
    const rep = r.ai!;
    const rows = ROWS.filter((x) => x.key !== "robustesse" && x.key !== "critical_constraints");
    const figures = (after: ScenarioSummary) => `<table class="prop-figs"><tbody>${rows.map((x) => {
      const a = r.before[x.key], b = after[x.key];
      const neutral = x.key === "postes_n1_fragiles" && r.before.postes_non_alimentes !== after.postes_non_alimentes;
      const cls = neutral || a === b || a == null || b == null ? "" : (x.lower ? b < a : b > a) ? "better-text" : "worse-text";
      return `<tr><td>${x.label}</td><td>${x.fmt(a)}</td><td>→</td><td class="${cls}"${neutral ? ` title="${N1_NOTE}"` : ""}>${x.fmt(b)}</td></tr>`;
    }).join("")}</tbody></table>`;
    const src = r.source === "ia" ? `<span class="src src-ia">IA, vérifiée par le simulateur</span>` : `<span class="src">Recherche sur le graphe</span>`;
    const g = r.graph;
    const sameOut = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");
    const graphSection = !g ? "" : `
      <h4>Ce que propose la recherche sur le graphe <small class="muted">flot maximum (Menger) + calcul DC</small></h4>
      ${!g.ok ? `<p class="small muted">${esc(g.reasons[0] ?? "Pas de proposition.")}</p>`
        : g.chosen ? `<p class="small ok">C'est la proposition retenue ci-dessus${r.ai?.used ? " (l'IA n'a pas trouvé mieux)" : ""}.</p>`
        : sameOut(g.out, r.out) ? `<p class="small ok">Même manœuvre que l'IA : les deux méthodes sont d'accord.</p>`
        : `<div class="prop-graph">
            <ul class="pop-details">${g.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
            ${g.after ? figures(g.after) : ""}
            <p class="small muted">L'IA a été préférée : résultat au moins aussi bon (postes coupés, déficit HTA, MW non desservis,
              surcharges, puis nombre de manœuvres). Vous pouvez quand même garder celle du graphe pour les comparer.</p>
            <button id="prop-add-graph">➕ Ajouter au tableau</button>
          </div>`}`;
    m.innerHTML = `
      <div class="modal-box prop-box">
        <div class="modal-head">
          <h3>Proposition de stratégie <small class="muted">${esc(human(r.at))} · ${r.evaluated} manœuvre(s) simulée(s)</small></h3>
          <button id="modal-close" title="Fermer (Échap)">✕</button>
        </div>
        ${r.ok && created ? `<div class="prop-kept">
            <div><b>Ajoutée au tableau : « ${esc(created.name)} »</b> ${src}</div>
            ${r.rationale ? `<p>${esc(r.rationale)}</p>` : ""}
            <ul class="pop-details">${r.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
            ${r.after ? figures(r.after) : ""}
          </div>` : `<p class="prop-none">${esc(r.reasons[0] ?? "Pas de proposition.")}</p>`}
        ${graphSection}
        ${rep.error ? `<p class="small warn">IA : ${esc(rep.error)}${r.ok && r.source === "graphe" ? " La proposition vient de la recherche sur le graphe." : ""}</p>` : ""}
        ${rep.used ? `
          <h4>Analyse de l'IA <small class="muted">${esc(rep.model)}</small></h4>
          <p>${esc(rep.analysis || "—")}</p>
          <h4>Stratégies de l'IA, vérifiées par le simulateur</h4>
          ${rep.strategies.length ? `<ol class="ai-list">${rep.strategies.map((s) => `<li class="${s.accepted ? "ok" : "ko"}">
              <b>${s.labels.length ? s.labels.map(esc).join(" + ") : "aucune manœuvre"}</b>
              <span class="${s.accepted ? "better-text" : "worse-text"}">${s.accepted ? "✓ vérifiée" : `✕ rejetée : ${esc(s.verdict)}`}</span>
              ${s.rationale ? `<div class="small muted">${esc(s.rationale)}</div>` : ""}
            </li>`).join("")}</ol>` : `<p class="small muted">L'IA n'a proposé aucune manœuvre.</p>`}` : ""}
        <p class="small muted">L'IA propose, le simulateur vérifie chaque stratégie avec les mêmes règles que la recherche sur le graphe
          (aucune nouvelle contrainte critique, amélioration réelle), <b>l'opérateur décide</b>. Rien n'est écrit dans la base.</p>
      </div>`;
    document.body.appendChild(m);
    this.modal = m;
    document.addEventListener("keydown", this.onKey);
    m.querySelector("#modal-close")!.addEventListener("click", () => this.closeModal());
    m.querySelector<HTMLButtonElement>("#prop-add-graph")?.addEventListener("click", (e) => {
      const at = this.host.at();
      const s = this.create(this.freeName("Proposition graphe"), g!.out, at);
      if (!s) return;
      s.note = g!.reasons.join(" · ");
      this.save();
      this.host.apply(s.out, at);
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true;
      b.textContent = `✓ Ajoutée : « ${s.name} »`;
    });
    m.addEventListener("click", (e) => {
      if (e.target === m) this.closeModal();
    });
  }

  private closeModal() {
    this.modal?.remove();
    this.modal = undefined;
    document.removeEventListener("keydown", this.onKey);
  }

  private renderModal({ cmp, svgs }: { cmp: ScenarioComparison; svgs: Record<string, string> }) {
    this.closeModal();
    const m = document.createElement("div");
    m.className = "modal";
    const cols = cmp.scenarios;
    const cell = (key: keyof ScenarioSummary, v: number | null, d: number | undefined, lower: boolean, cutDelta = 0) => {
      const row = ROWS.find((r) => r.key === key)!;
      const neutral = key === "postes_n1_fragiles" && !!cutDelta;
      const better = !neutral && d != null && d !== 0 && (lower ? d < 0 : d > 0);
      const worse = !neutral && d != null && d !== 0 && !better;
      return `<td class="${better ? "better" : worse ? "worse" : ""}"${neutral ? ` title="${N1_NOTE}"` : ""}>${row.fmt(v)}${
        d ? `<small> (${d > 0 ? "+" : ""}${Number.isInteger(d) ? d : d.toFixed(1)})</small>` : ""}</td>`;
    };
    const list = (title: string, items: string[], cls = "") =>
      items.length ? `<div class="small ${cls}"><b>${title}</b> ${items.map(esc).join(", ")}</div>` : "";
    m.innerHTML = `
      <div class="modal-box">
        <div class="modal-head">
          <h3>Comparaison des stratégies <small class="muted">${human(cmp.at)} · ${cmp.is_forecast ? "prévisionnel" : "historique"}
            · transits estimés (calcul DC) pour tous, pour comparer à l'identique</small></h3>
          <button id="modal-close" title="Fermer (Échap)">✕</button>
        </div>
        <div class="scen-grid" style="--cols:${cols.length + 1}">
          <table class="scen-table">
            <thead><tr><th></th><th>Référence<br><small class="muted">sans simulation</small></th>${cols.map((c) => `
              <th class="${c.id === this.confirmed ? "retained" : ""}">${esc(c.name)}
                ${c.id === cmp.best_id ? `<br><span class="scen-best" title="Classement : postes coupés, puis déficit HTA, puis MW non desservis, puis surcharges, puis N-1">★ meilleur score</span>` : ""}
                ${c.id === this.confirmed ? `<br><span class="scen-badge">✓ Retenu</span>` : ""}</th>`).join("")}</tr></thead>
            <tbody>
              <tr class="svg-row"><td>Schéma</td><td>${svgs.ref}</td>${cols.map((c) => `<td>${svgs[c.id] ?? ""}</td>`).join("")}</tr>
              <tr><td>Ouvrages modifiés</td><td class="muted">—</td>${cols.map((c) =>
                `<td class="small">${c.out.map((id) => esc(this.host.label(id))).join("<br>")}</td>`).join("")}</tr>
              ${ROWS.map((r) => `<tr><td>${r.label}</td><td>${r.fmt(cmp.reference[r.key])}</td>${cols.map((c) =>
                cell(r.key, c.summary[r.key], c.delta[r.key], r.lower, c.delta.postes_non_alimentes ?? 0)).join("")}</tr>`).join("")}
              <tr><td>Ce qui change</td><td class="muted small">état de référence à cette date</td>${cols.map((c) => `<td>
                ${list("Coupés :", c.new_cut, "worse-text")}${list("Réalimentés :", c.restored, "better-text")}
                ${list("Perdent le N-1 :", c.new_fragile, "warn")}
                ${c.new_constraints.length ? `<ul class="pop-details">${c.new_constraints.slice(0, 4).map((x) => `<li>${esc(x)}</li>`).join("")}${
                  c.new_constraints.length > 4 ? `<li>… ${c.new_constraints.length - 4} autre(s)</li>` : ""}</ul>` : ""}
                ${!c.new_cut.length && !c.restored.length && !c.new_fragile.length && !c.new_constraints.length ? `<span class="small ok">Aucune nouvelle contrainte</span>` : ""}
              </td>`).join("")}</tr>
              <tr><td>Transits qui changent le plus<br><small class="muted">MW avant → après</small></td><td class="muted small">référence</td>${
                cols.map((c) => `<td>${flowTable(c.flow_changes)}</td>`).join("")}</tr>
              <tr><td></td><td></td>${cols.map((c) => `<td><div class="row">
                <button data-show="${esc(c.id)}">Afficher sur la carte</button>
                <button data-confirm="${esc(c.id)}" class="${c.id === this.confirmed ? "" : "primary"}">${c.id === this.confirmed ? "Annuler la confirmation" : "✓ Retenir cette stratégie"}</button>
                <button data-del="${esc(c.id)}" class="btn-del" title="Supprimer cette stratégie">✕ Supprimer</button>
              </div></td>`).join("")}</tr>
            </tbody>
          </table>
        </div>
        <p class="small muted">Vert = meilleur que la référence, rouge = moins bon. Le « meilleur score » est un classement
          indicatif ; <b>la décision et la confirmation restent à l'opérateur</b>.</p>
      </div>`;
    document.body.appendChild(m);
    this.modal = m;
    const close = () => this.closeModal();
    document.addEventListener("keydown", this.onKey);
    m.querySelector("#modal-close")!.addEventListener("click", close);
    m.addEventListener("click", (e) => {
      if (e.target === m) close();
    });
    m.querySelectorAll<HTMLElement>("button[data-show]").forEach((b) => b.addEventListener("click", () => {
      const s = this.list.find((x) => x.id === b.dataset.show);
      if (s) {
        close();
        this.select(s.id);
      }
    }));
    m.querySelectorAll<HTMLElement>("button[data-confirm]").forEach((b) => b.addEventListener("click", () => this.confirm(b.dataset.confirm!)));
    m.querySelectorAll<HTMLElement>("button[data-del]").forEach((b) => b.addEventListener("click", () => this.remove(b.dataset.del!)));
  }
}
