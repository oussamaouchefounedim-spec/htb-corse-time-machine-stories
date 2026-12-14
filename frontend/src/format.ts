import type { AppConfig, Constraint, FlowChange, LineStatus, NetworkState, Security } from "./types";

// Defaults; overridden at boot by config/app.config.json (applyStatusConfig).
export const STATUS_COLORS: Record<LineStatus, string> = {
  en_service: "#88D910",
  degrade: "#22d3ee",
  consignee: "#ffb000",
  defaut: "#ff4d4d",
  projet: "#a78bfa",
  deposee: "#6b7280",
  simulee: "#f472b6",
  ouverte: "#94a3b8",
};

export const STATUS_LABELS: Record<LineStatus, string> = {
  en_service: "Sous tension",
  degrade: "État dégradé (limitée)",
  consignee: "Consignée (travaux)",
  defaut: "Défaut",
  projet: "En projet",
  deposee: "Déposée",
  simulee: "Retirée (simulation)",
  ouverte: "Bouclage ouvert (exploitation normale)",
};

/** Statuses (labels, colours) come from the configuration file, not from the code. */
/** Loading thresholds (%) of the configuration (analysis.high_load_pct, overload_pct). */
export const LOAD_PCT = { high: 90, over: 100 };

export function applyStatusConfig(cfg: AppConfig) {
  for (const [k, v] of Object.entries(cfg.statuses) as [LineStatus, { label: string; color: string }][]) {
    STATUS_LABELS[k] = v.label;
    STATUS_COLORS[k] = v.color;
  }
  LOAD_PCT.high = cfg.analysis.high_load_pct;
  LOAD_PCT.over = cfg.analysis.overload_pct;
}

/** Lines whose transit changes most between two states (same rule as backend scenarios.flow_changes). */
export function flowChanges(before: NetworkState, after: NetworkState, top = 6, minMw = 1): FlowChange[] {
  const prev = new Map(before.lines.map((l) => [l.id, l]));
  const out: FlowChange[] = [];
  for (const l of after.lines) {
    const b = prev.get(l.id);
    if (!b) continue;
    const mw0 = Math.abs(b.flow_mw ?? 0);
    const mw1 = Math.abs(l.flow_mw ?? 0);
    if (Math.abs(mw1 - mw0) < minMw) continue;
    const r = (v: number) => Math.round(v * 10) / 10;
    out.push({ line_id: l.id, name: l.name, before_mw: r(mw0), after_mw: r(mw1), delta_mw: r(mw1 - mw0),
      before_pct: b.loading_pct, after_pct: l.loading_pct, status: l.status });
  }
  return out.sort((a, b) => Math.abs(b.delta_mw) - Math.abs(a.delta_mw)).slice(0, top);
}

/** Table "line: before → after MW (loading after)", used by the impact popup and the scenario comparison. */
export function flowTable(fc: FlowChange[]): string {
  if (!fc.length) return `<p class="small muted">Aucun transit ne varie de plus de 1 MW.</p>`;
  const pct = (p: number | null) => (p == null ? "" : `<span class="${p >= LOAD_PCT.over ? "worse-text" : p >= LOAD_PCT.high ? "warn" : "muted"}">${p} %</span>`);
  const v = (x: number) => (x < 10 ? x.toFixed(1) : Math.round(x).toString());
  return `<table class="flow-table">${fc.map((f) => `<tr>
    <td>${esc(f.name)}</td>
    <td class="num">${v(f.before_mw)} → <b>${v(f.after_mw)}</b> MW</td>
    <td class="num small">${f.delta_mw > 0 ? "+" : "−"}${v(Math.abs(f.delta_mw))}</td>
    <td class="num small">${pct(f.after_pct)}</td></tr>`).join("")}</table>`;
}

export const LEVEL_COLORS: Record<Constraint["level"], string> = {
  critique: "#ff4d4d",
  alerte: "#ffb000",
  info: "#38bdf8",
};

export const CONSTRAINT_ICONS: Record<string, string> = {
  non_alimente: "⛔", delestage: "⛔", n1: "⚠", surcharge: "🔥", charge_elevee: "▲",
  deficit: "⚡", import: "⇄", limitation: "↧", defaut: "✖", annotation: "✎", secours: "⛑", consigne: "☰", bouclage: "⟲",
};

export const mw = (v: number | null | undefined, digits = 0) => (v == null ? "—" : `${v.toFixed(digits)} MW`);

export const SECURITY_COLORS: Record<Security, string> = {
  securise: "#88D910",
  n1_fragile: "#ffb000",
  non_alimente: "#ff4d4d",
};

export const SECURITY_LABELS: Record<Security, string> = {
  securise: "Sécurisé (N-1)",
  n1_fragile: "N-1 non garanti",
  non_alimente: "Non alimenté",
};

export const KIND_LABELS: Record<string, string> = {
  poste: "Poste source 90 kV",
  centrale: "Centrale thermique",
  hydro: "Centrale hydraulique",
  interconnexion: "Interconnexion (import)",
};

export const TECH_LABELS: Record<string, string> = {
  aerien: "Aérien",
  souterrain: "Souterrain",
  "sous-marin": "Sous-marin (CA)",
  hvdc: "Courant continu (HVDC)",
};

const pad = (n: number) => String(n).padStart(2, "0");

/** 'YYYY-MM-DDTHH:MM' (local) -> minutes since epoch */
export const toMin = (s: string) => Math.round(new Date(s).getTime() / 60000);

/** minutes since epoch -> 'YYYY-MM-DDTHH:MM' (local) */
export function fromMin(m: number): string {
  const d = new Date(m * 60000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function human(s: string, withTime = true): string {
  const d = new Date(s);
  return withTime
    ? d.toLocaleString("fr-FR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
}

export function chip(text: string, color: string): string {
  return `<span class="chip" style="--c:${color}">${esc(text)}</span>`;
}

export const statusChip = (s: LineStatus) => chip(STATUS_LABELS[s], STATUS_COLORS[s]);
export const securityChip = (s: Security | null) => (s ? chip(SECURITY_LABELS[s], SECURITY_COLORS[s]) : "—");

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function toast(msg: string, isError = false) {
  const el = document.getElementById("toast")!;
  el.textContent = msg;
  el.className = `toast ${isError ? "error" : ""}`;
  window.clearTimeout((toast as unknown as { t?: number }).t);
  (toast as unknown as { t?: number }).t = window.setTimeout(() => el.classList.add("hidden"), 3500);
}
