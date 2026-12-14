/**
 * Contre-expertise ("Red Team") investigation workspace (POST /api/review): an independent reviewer that challenges
 * a strategy study. Docked on the right so the map stays visible on the left.
 *
 * - Findings A / B / C (verified issue, assumption to review, evidence missing): click one to see its explanation,
 *   evidence, source (URL, retrieval time, period, resolution, nature), detection rule, limitations, missing
 *   information and recommended verification; the map highlights the poste / line only when the finding is
 *   spatially justified (regional weather or fire values never point at a line).
 * - The engineer's decision per finding (À examiner, Vérifié, Limitation acceptée, Non applicable + justification)
 *   stays in the browser (localStorage) and is printed in the Word report: it never changes the network or the
 *   simulation.
 * - Evidence summary (counts, sources consulted / unavailable, limitations), external observations, robustness tests.
 *   No overall safety score.
 */
import { api } from "./api";
import { esc, human, toast } from "./format";
import type { Review, ReviewFinding, ReviewKind } from "./types";

const KIND: Record<ReviewKind, { letter: string; label: string; plural: string; color: string; hint: string }> = {
  verifie: { letter: "A", label: "Problème vérifié", plural: "Problèmes vérifiés", color: "#ff6b6b",
    hint: "Contradiction ou condition établie par les données disponibles" },
  hypothese: { letter: "B", label: "Hypothèse à revoir", plural: "Hypothèses à revoir", color: "#ffb000",
    hint: "Le résultat dépend d'une valeur estimée ou d'un modèle approché" },
  manquant: { letter: "C", label: "Preuve manquante", plural: "Preuves manquantes", color: "#94a3b8",
    hint: "La conclusion ne peut pas être établie avec les données disponibles" },
};
const CATEGORY: Record<ReviewFinding["category"], string> = {
  electrique: "Hypothèses électriques", qualite: "Données et modèle", n1: "Sécurité N-1", hta: "Reprise HTA",
  travaux: "Travaux programmés", meteo: "Météo", feu: "Danger d'incendie", terrain: "Terrain et accès",
};
const SEV: Record<string, string> = { haute: "Priorité haute", moyenne: "Priorité moyenne", basse: "Priorité basse" };
export const DECISIONS = [
  ["a_examiner", "À examiner"], ["verifie", "Vérifié"], ["limitation", "Limitation acceptée"], ["non_applicable", "Non applicable"],
] as const;
type Decision = { status: string; note: string };

export interface ReviewOptions {
  /** Highlight the finding's postes / lines on the map (only called for spatially justified findings); null = clear. */
  locate?: (f: ReviewFinding | null) => void;
  /** Where the reviewed study comes from (shown in the header). */
  origin?: string;
  onClose?: () => void;
}

const storeKey = (at: string, out: string[]) => `htb-review2:${at}:${[...out].sort().join(",")}`;

export function readDecisions(at: string, out: string[]): Record<string, Decision> {
  try {
    return JSON.parse(localStorage.getItem(storeKey(at, out)) ?? "{}");
  } catch {
    return {};
  }
}

const decided = (d?: Decision) => !!d?.status && (d.status !== "non_applicable" || !!d.note.trim());

let dock: HTMLElement | null = null;
let closeCb: (() => void) | undefined;
const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeReview();

export function closeReview() {
  dock?.remove();
  dock = null;
  document.removeEventListener("keydown", onKey);
  document.body.classList.remove("rv-docked");
  const cb = closeCb;
  closeCb = undefined;
  cb?.();
}

const fr = (ts?: string | null) => (ts ? ts.replace("T", " ").replace("Z", " UTC") : "—");
const spatial = (f: ReviewFinding) => f.line_ids.length + f.substation_ids.length > 0;

function sourceHtml(s: ReviewFinding["source"]) {
  return `<table class="kv rv-src">
    <tr><td>Source</td><td>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)}</a>` : esc(s.name)}</td></tr>
    <tr><td>Nature</td><td>${esc(s.nature)}</td></tr>
    ${s.period ? `<tr><td>Période observée / prévue</td><td>${esc(s.period)}</td></tr>` : ""}
    ${s.resolution ? `<tr><td>Lieu, maille, résolution</td><td>${esc(s.resolution)}</td></tr>` : ""}
    ${s.retrieved_at ? `<tr><td>Récupérée le</td><td>${esc(fr(s.retrieved_at))}</td></tr>` : ""}
  </table>`;
}

function detailHtml(f: ReviewFinding, d: Decision | undefined): string {
  const k = KIND[f.kind];
  return `<article class="rv-detail" style="--k:${k.color}">
    <header>
      <span class="rv-kind" title="${esc(k.hint)}">${k.letter} · ${k.label}</span>
      ${f.severity ? `<span class="rv-sev sev-${f.severity}">${SEV[f.severity]}</span>` : ""}
      <span class="rv-cat">${esc(CATEGORY[f.category])}</span>
    </header>
    <h3>${esc(f.title)}</h3>
    <p>${esc(f.message)}</p>
    <div class="rv-where">
      ${spatial(f) ? `<button class="rv-locate">📍 Localiser sur la carte</button>`
        : `<span class="muted small">Pas de localisation sur la carte : ${f.category === "meteo" ? "donnée régionale" : "constat sur l'étude entière"}.</span>`}
      <span class="small"><b>Concerne :</b> ${f.affected.elements.length ? f.affected.elements.map(esc).join(", ") : "l'étude entière"}
        ${f.affected.period ? ` · <b>Période :</b> ${esc(f.affected.period)}` : ""}</span>
    </div>
    <h4>Pourquoi c'est important</h4><p>${esc(f.why)}</p>
    ${f.evidence.length ? `<h4>Preuves, mesures et hypothèses</h4>
      <table class="kv rv-ev">${f.evidence.map((e) => `<tr><td>${esc(e.label)}</td><td>${esc(e.value)}</td></tr>`).join("")}</table>` : ""}
    <h4>Source</h4>${sourceHtml(f.source)}
    <h4>Règle de détection</h4><p class="small">${esc(f.rule)}</p>
    ${f.limitations.length ? `<h4>Limites</h4><ul class="small">${f.limitations.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}
    ${f.missing ? `<h4>Information manquante</h4><p class="small">${esc(f.missing)}</p>` : ""}
    <h4>Vérification humaine recommandée</h4><p class="rv-verify">${esc(f.verify)}</p>
    <section class="rv-decide">
      <h4>Décision de l'ingénieur <small class="muted">gardée dans ce navigateur, ne modifie ni le réseau ni la simulation</small></h4>
      <div class="rv-choices" role="radiogroup">${DECISIONS.map(([v, l]) =>
        `<label><input type="radio" name="rv-dec" value="${v}"${d?.status === v ? " checked" : ""}/> ${l}</label>`).join("")}</div>
      <textarea class="rv-note" maxlength="300" rows="2" placeholder="Commentaire${d?.status === "non_applicable" ? " – justification obligatoire" : ""}">${esc(d?.note ?? "")}</textarea>
      <p class="rv-need small warn"${d?.status === "non_applicable" && !d.note.trim() ? "" : " hidden"}>« Non applicable » doit être justifié.</p>
    </section>
  </article>`;
}

function listHtml(r: Review, dec: Record<string, Decision>): string {
  if (!r.findings.length)
    return `<p class="rv-none">Aucun constat : aucune règle de détection ne s'est déclenchée pour cette étude. Les sources consultées sont dans la synthèse.</p>`;
  return (Object.keys(KIND) as ReviewKind[]).map((kind) => {
    const fs = r.findings.filter((f) => f.kind === kind);
    return `<h5 style="--k:${KIND[kind].color}">${KIND[kind].letter}. ${KIND[kind].plural} <span>${fs.length}</span></h5>
      ${fs.length ? fs.map((f) => `<button class="rv-item" data-id="${esc(f.id)}" style="--k:${KIND[kind].color}">
        <i class="rv-dot ${decided(dec[f.id]) ? "done" : ""}" title="${decided(dec[f.id]) ? "traité" : "non traité"}"></i>
        <span>${esc(f.title)}</span>${f.severity === "haute" ? `<b class="rv-hi" title="Priorité haute">!</b>` : ""}${spatial(f) ? `<small title="localisable sur la carte">📍</small>` : ""}
      </button>`).join("") : `<p class="muted small rv-empty">Aucun.</p>`}`;
  }).join("");
}

function summaryHtml(r: Review, dec: Record<string, Decision>): string {
  const done = r.findings.filter((f) => decided(dec[f.id])).length;
  const ext = r.sources.filter((s) => !s.internal);
  return `<div class="rv-big">${(Object.keys(KIND) as ReviewKind[]).map((k) =>
      `<div style="--k:${KIND[k].color}"><b>${r.counts[k]}</b><span>${KIND[k].letter}. ${r.counts[k] > 1 ? KIND[k].plural : KIND[k].label}</span></div>`).join("")}
      <div><b>${done} / ${r.findings.length}</b><span>constats traités par l'ingénieur</span></div></div>
    <p class="rv-disclaimer">Pas de note globale de sûreté : cette revue montre ce qui est établi, ce qui repose sur une hypothèse et ce qui
      manque. <b>La décision reste humaine.</b></p>
    <h4>Sources externes</h4>
    <table class="rv-table"><thead><tr><th>Source</th><th>État</th><th>Utilisée pour</th><th>Récupérée le</th><th>Licence / version</th></tr></thead>
      <tbody>${ext.map((s) => {
        const ok = s.status === "ok" || s.status === "cache";
        return `<tr><td>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)}</a>` : esc(s.name)}</td>
          <td class="${ok ? "ok" : s.status.startsWith("indispo") || s.status.startsWith("partielle") ? "bad" : "muted"}">${ok ? "✓ consultée" + (s.status === "cache" ? " (cache)" : "") : esc(s.status)}</td>
          <td class="small">${esc(s.used_for ?? "")}</td><td class="small">${esc(fr(s.retrieved_at))}</td>
          <td class="small">${esc([s.licence, s.version].filter(Boolean).join(" ; "))}</td></tr>`;
      }).join("")}</tbody></table>
    ${r.summary.sources_unavailable.length ? `<p class="warn small">Sources indisponibles : ${r.summary.sources_unavailable.map(esc).join(" ; ")}.
      Aucune valeur n'est inventée à leur place.</p>` : `<p class="ok small">✓ Toutes les sources nécessaires ont répondu.</p>`}
    <h4>Données de l'application</h4>
    <p class="small">Jeu : <b>${esc(r.data_version.dataset)}</b>${r.data_version.last_import ? ` · dernier import n° ${r.data_version.last_import.id} du ${esc(fr(r.data_version.last_import.imported_at))}` : ""}
      · revue générée le ${esc(fr(r.generated_at))}.</p>
    <h4>Limites importantes</h4><ul class="small">${r.summary.limitations.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`;
}

function observationsHtml(r: Review): string {
  if (!r.observations.length) return `<p class="muted">Aucune observation externe disponible pour cette étude (voir l'état des sources dans la synthèse).</p>`;
  return `<p class="small muted">Chaque valeur avec sa source, sa date, son lieu et sa nature. Une valeur régionale ou lue à un poste ne prouve
      pas l'exposition d'une ligne : le tracé réel des lignes est inconnu.</p>
    <table class="rv-table rv-obs"><thead><tr><th>Source</th><th>Date</th><th>Lieu / maille</th><th>Valeurs</th><th>Nature · résolution</th><th>Récupérée</th></tr></thead>
    <tbody>${r.observations.map((o) => `<tr>
      <td><a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(o.source)}</a></td>
      <td class="small">${esc(o.date)}</td><td class="small">${esc(o.location)}<br><span class="muted">postes : ${o.postes.map(esc).join(", ")}</span></td>
      <td class="small">${Object.entries(o.values).map(([k, v]) => `${esc(k)} : <b>${esc(String(v ?? "—"))}</b>`).join("<br>")}</td>
      <td class="small">${esc(o.nature)}<br><span class="muted">${esc(o.resolution)}</span></td><td class="small">${esc(fr(o.retrieved_at))}</td></tr>`).join("")}</tbody></table>`;
}

function testsHtml(r: Review): string {
  const s = r.study, ref = r.reference;
  const row = (l: string, a: number | null, b: number | null) =>
    `<tr><td>${l}</td><td><b>${a ?? "—"}</b></td><td>${b ?? "—"}</td></tr>`;
  const m = r.model_check;
  return `<h4>Résultat de l'étude examinée <small class="muted">calcul DC de l'application</small></h4>
    <table class="rv-table"><thead><tr><th></th><th>Avec la stratégie</th><th>Sans la stratégie</th></tr></thead><tbody>
      ${row("Postes non alimentés", s.postes_non_alimentes, ref.postes_non_alimentes)}
      ${row("Postes en N-1 non garanti", s.postes_n1_fragiles, ref.postes_n1_fragiles)}
      ${row("Surcharges", s.overloads, ref.overloads)}
      ${row("Puissance non desservie (MW)", s.shed_mw, ref.shed_mw)}
      ${row("Déficit de reprise HTA (MW)", s.hta_deficit_mw, ref.hta_deficit_mw)}
      ${row("Charge max. d'une ligne (%)", s.max_loading_pct, ref.max_loading_pct)}</tbody></table>
    <h4>Tests de robustesse <small class="muted">même étude, une seule hypothèse modifiée</small></h4>
    <div class="rv-tests">${r.tests.map((t) => `<div class="rv-test ${t.holds ? "holds" : "breaks"}">
      <b>${esc(t.label)}</b><span>${t.holds ? "✓ la conclusion tient" : "⚠ la conclusion change"}</span>
      ${t.changes.length ? `<ul>${t.changes.slice(0, 4).map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}</div>`).join("")}</div>
    <h4>Modèle et mesures</h4>
    ${m ? `<p class="small">Transits mesurés le ${esc(human(m.at))}${m.same_instant ? "" : " (même jour et même heure, année mesurée)"} :
      écart médian <b>${m.median_gap_pct} %</b> sur ${m.lines} lignes.</p>
      <table class="rv-table"><thead><tr><th>Ligne</th><th>Mesuré</th><th>Modèle</th><th>Écart</th></tr></thead><tbody>
      ${m.worst.map((w) => `<tr><td>${esc(w.name)}</td><td>${w.measured_mw} MW</td><td>${w.model_mw} MW</td><td>${w.gap_pct} %</td></tr>`).join("")}</tbody></table>`
      : `<p class="small muted">Aucune mesure comparable : le modèle n'a pas pu être confronté au réseau réel.</p>`}
    ${r.works.length ? `<h4>Autres travaux actifs à l'instant étudié</h4><ul class="small">${r.works.map((w) =>
      `<li>${esc(w.line)} · ${esc(w.status)} · ${esc(w.start)} → ${esc(w.end)}${w.work_ref ? ` (${esc(w.work_ref)})` : ""}</li>`).join("")}</ul>` : ""}`;
}

/** Show a review already computed (3D view) in the investigation workspace. */
export function showReview(r: Review, opts: ReviewOptions = {}) {
  closeCb = undefined;                          // replacing the loading panel (or a previous review) is not a close
  closeReview();
  const out = r.strategy.out;
  let dec = readDecisions(r.at, out);
  const el = document.createElement("aside");
  el.className = "rv-dock";
  el.setAttribute("aria-label", "Contre-expertise");
  el.innerHTML = `
    <div class="rv-head">
      <div>
        <h2>🔍 Contre-expertise <small>revue indépendante et contradictoire</small></h2>
        <p class="small"><b>${esc(r.strategy.name)}</b>${opts.origin ? ` <span class="muted">(${esc(opts.origin)})</span>` : ""} ·
          ${esc(human(r.at))} <span class="tag ${r.is_forecast ? "forecast" : ""}">${r.is_forecast ? "prévisionnel" : "historique"}</span><br>
          <span class="muted">${r.strategy.changes.length ? r.strategy.changes.map(esc).join(" · ") : "aucune manœuvre : réseau de la date"}</span></p>
      </div>
      <div class="rv-actions"><button class="rv-word primary" title="Rapport Word en français avec les décisions">⬇ Rapport Word</button>
        <button class="rv-x" title="Fermer (Échap)">✕</button></div>
    </div>
    <nav class="rv-tabs" role="tablist">
      <button data-tab="findings" class="active">Constats <span>${r.findings.length}</span></button>
      <button data-tab="summary">Synthèse des preuves</button>
      <button data-tab="obs">Observations externes <span>${r.observations.length}</span></button>
      <button data-tab="tests">Étude et tests</button>
    </nav>
    <div class="rv-body">
      <section data-pane="findings" class="rv-split"><div class="rv-list"></div><div class="rv-pane"></div></section>
      <section data-pane="summary" class="rv-scroll" hidden></section>
      <section data-pane="obs" class="rv-scroll" hidden>${observationsHtml(r)}</section>
      <section data-pane="tests" class="rv-scroll" hidden>${testsHtml(r)}</section>
    </div>`;
  document.body.appendChild(el);
  document.body.classList.add("rv-docked");
  dock = el;
  closeCb = opts.onClose;
  document.addEventListener("keydown", onKey);
  el.querySelector(".rv-x")!.addEventListener("click", closeReview);

  const list = el.querySelector<HTMLElement>(".rv-list")!;
  const pane = el.querySelector<HTMLElement>(".rv-pane")!;
  const summary = el.querySelector<HTMLElement>('[data-pane="summary"]')!;
  let current: string | null = null;

  const save = (id: string, d: Decision) => {
    dec = { ...readDecisions(r.at, out), [id]: d };
    localStorage.setItem(storeKey(r.at, out), JSON.stringify(dec));
    list.querySelector(`.rv-item[data-id="${CSS.escape(id)}"] .rv-dot`)?.classList.toggle("done", decided(d));
    summary.innerHTML = summaryHtml(r, dec);
  };

  const select = (id: string) => {
    const f = r.findings.find((x) => x.id === id);
    if (!f) return;
    current = id;
    list.querySelectorAll(".rv-item").forEach((b) => b.classList.toggle("active", (b as HTMLElement).dataset.id === id));
    pane.innerHTML = detailHtml(f, dec[id]);
    pane.scrollTop = 0;
    opts.locate?.(spatial(f) ? f : null);
    pane.querySelector(".rv-locate")?.addEventListener("click", () => opts.locate?.(f));
    const note = pane.querySelector<HTMLTextAreaElement>(".rv-note")!;
    const need = pane.querySelector<HTMLElement>(".rv-need")!;
    const update = () => {
      const status = pane.querySelector<HTMLInputElement>('input[name="rv-dec"]:checked')?.value ?? "";
      need.hidden = !(status === "non_applicable" && !note.value.trim());
      note.placeholder = status === "non_applicable" ? "Commentaire – justification obligatoire" : "Commentaire";
      save(id, { status, note: note.value });
    };
    pane.querySelectorAll('input[name="rv-dec"]').forEach((i) => i.addEventListener("change", update));
    note.addEventListener("input", update);
  };

  list.innerHTML = listHtml(r, dec);
  summary.innerHTML = summaryHtml(r, dec);
  list.querySelectorAll<HTMLElement>(".rv-item").forEach((b) => b.addEventListener("click", () => select(b.dataset.id!)));
  if (r.findings.length) select(r.findings[0].id);
  else pane.innerHTML = `<p class="rv-none">Rien à examiner : voir la synthèse des preuves.</p>`;

  el.querySelectorAll<HTMLButtonElement>(".rv-tabs button").forEach((b) => b.addEventListener("click", () => {
    el.querySelectorAll(".rv-tabs button").forEach((x) => x.classList.toggle("active", x === b));
    el.querySelectorAll<HTMLElement>("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
    if (b.dataset.tab !== "findings") opts.locate?.(null);
    else if (current) select(current);
  }));

  el.querySelector<HTMLButtonElement>(".rv-word")!.addEventListener("click", async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const missing = r.findings.filter((f) => dec[f.id]?.status === "non_applicable" && !dec[f.id].note.trim());
    if (missing.length) {
      toast(`Justifier « Non applicable » avant l'export : ${missing.map((f) => f.title).join(" ; ")}`, true);
      select(missing[0].id);
      return;
    }
    btn.disabled = true;
    btn.textContent = "Rapport en cours…";
    try {
      const blob = await api.reviewReport(r.at, r.strategy.name, out, dec);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `contre-expertise_${r.at.slice(0, 10)}.docx`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (err) {
      toast(`Rapport impossible : ${String(err)}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "⬇ Rapport Word";
    }
  });
}

/** Run the Contre-expertise of a strategy and open the workspace (loading state first). */
export async function openReview(at: string, name: string, out: string[], opts: ReviewOptions = {}) {
  closeReview();
  const wait = document.createElement("aside");
  wait.className = "rv-dock rv-wait";
  wait.innerHTML = `<div class="rv-head"><h2>🔍 Contre-expertise de « ${esc(name)} »</h2><button class="rv-x">✕</button></div>
    <ol class="rv-steps"><li>Tests de robustesse de la conclusion</li><li>Confrontation du modèle aux transits mesurés</li>
      <li>N-1, reprise HTA, travaux programmés, qualité des données</li>
      <li>Sources externes : Open-Meteo, Copernicus EFFIS, Copernicus DEM, OpenStreetMap</li></ol>
    <p class="small muted">Première consultation d'une source : quelques secondes (réponses gardées en cache ensuite).</p>`;
  document.body.appendChild(wait);
  document.body.classList.add("rv-docked");
  dock = wait;
  closeCb = opts.onClose;
  wait.querySelector(".rv-x")!.addEventListener("click", closeReview);
  document.addEventListener("keydown", onKey);
  try {
    const r = await api.review(at, name, out);
    if (dock !== wait) return;                  // closed while loading
    showReview(r, opts);
  } catch (e) {
    if (dock === wait) closeReview();
    toast(`Contre-expertise impossible : ${String(e)}`, true);
  }
}
