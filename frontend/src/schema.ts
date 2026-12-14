/**
 * SVG drawings, generated from the API state (no hand-drawn files to maintain):
 *  - posteSvg():   single-line diagram of one substation (busbar, feeders with breaker open/closed,
 *                  transformers, load / generation);
 *  - htaSvg():     HTA (20 kV) takeover of a poste cut from the 90 kV network (only when it is isolated);
 *  - networkSvg(): vector schema of the whole network at a date, with numbered constraint markers
 *                  and their list, ready for SVG / PNG / Word export.
 * Both are plain strings, so the same drawing is used in map popups, in the Schéma view and in exports.
 */
import type { Constraint, LineState, NetworkState, Substation } from "./types";
import { CONSTRAINT_ICONS, LEVEL_COLORS, SECURITY_COLORS, SECURITY_LABELS, STATUS_COLORS, STATUS_LABELS, esc, human } from "./format";

const FONT = `font-family="Segoe UI, Inter, Arial, sans-serif"`;
const OPEN: LineState["status"][] = ["consignee", "defaut", "simulee"];
const fmtMw = (v: number) => `${Math.abs(v) < 10 ? Math.abs(v).toFixed(1) : Math.round(Math.abs(v))} MW`;

/** Lines that are physically present at the date (not planned, not removed). */
export const existingLines = (st: NetworkState, subId?: string) =>
  st.lines.filter((l) => l.status !== "projet" && l.status !== "deposee" && (!subId || l.from_id === subId || l.to_id === subId));

// ---------------------------------------------------------------- substation diagram
export interface SvgOptions {
  /** White background, dark ink, title block: for files and the Word report. */
  paper?: boolean;
}

export function posteSvg(sub: Substation, st: NetworkState, opt: SvgOptions = {}): { svg: string; width: number; height: number } {
  const subs = new Map(st.substations.map((s) => [s.id, s]));
  const feeders = existingLines(st, sub.id).sort((a, b) => a.name.localeCompare(b.name));
  const trs = sub.transformers ?? [];
  const isGen = sub.kind === "centrale" || sub.kind === "hydro";
  const below = trs.length + (isGen ? 1 : 0) || 1;
  const colW = 96;
  const width = Math.max(feeders.length, below, 2) * colW + 40;
  const top = opt.paper ? 40 : 0;
  const busY = top + 150;
  const height = busY + (sub.kind === "interconnexion" ? 70 : 180);
  const energised = sub.is_source || (sub.served_mw ?? 0) > 0 || sub.security !== "non_alimente";
  const busColor = !sub.active ? "#a78bfa" : sub.bus_out ? STATUS_COLORS.simulee : energised ? STATUS_COLORS.en_service : "#ff4d4d";
  const out: string[] = [];

  if (opt.paper) {
    out.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
    out.push(`<text x="20" y="26" font-size="15" font-weight="700">${esc(sub.name)}</text>`);
    out.push(`<text x="${width - 20}" y="26" font-size="11" text-anchor="end" fill="#6b7280">${esc(human(st.at))}</text>`);
  }

  // Feeders (lines) above the busbar
  feeders.forEach((l, i) => {
    const x = 20 + colW * i + colW / 2;
    const other = subs.get(l.from_id === sub.id ? l.to_id : l.from_id);
    const closed = !OPEN.includes(l.status) && l.status !== "ouverte";   // an open bouclage: breaker open
    const color = STATUS_COLORS[l.status];
    const dash = l.status === "degrade" ? ` stroke-dasharray="6 3"` : closed ? "" : ` stroke-dasharray="3 4"`;
    out.push(`<g><title>${esc(l.name)} — ${esc(STATUS_LABELS[l.status])}</title>`);
    out.push(`<text x="${x}" y="${top + 16}" font-size="11" font-weight="700" text-anchor="middle">${esc(other ? other.id : "?")}</text>`);
    out.push(`<text x="${x}" y="${top + 29}" font-size="9" text-anchor="middle" fill="${color}">${esc(STATUS_LABELS[l.status].split(" (")[0])}</text>`);
    if (l.flow_mw != null) {
      // positive flow_mw goes from_id -> to_id: arrow down = power enters this substation
      const incoming = (l.flow_mw > 0) === (l.to_id === sub.id);
      out.push(`<text x="${x}" y="${top + 42}" font-size="10" text-anchor="middle">${incoming ? "↓" : "↑"} ${fmtMw(l.flow_mw)}${
        l.loading_pct != null ? ` · ${l.loading_pct}%` : ""}</text>`);
    }
    out.push(`<line x1="${x}" y1="${top + 50}" x2="${x}" y2="${busY}" stroke="${color}" stroke-width="2.5"${dash}/>`);
    // breaker: filled square = closed, open square with a knife = open
    const by = top + 92;
    if (closed) out.push(`<rect x="${x - 8}" y="${by - 8}" width="16" height="16" fill="${color}" stroke="${color}"/>`);
    else {
      out.push(`<rect x="${x - 8}" y="${by - 8}" width="16" height="16" fill="${opt.paper ? "#fff" : "none"}" stroke="${color}" stroke-width="2"/>`);
      out.push(`<line x1="${x - 6}" y1="${by + 6}" x2="${x + 9}" y2="${by - 12}" stroke="${color}" stroke-width="2.5"/>`);
    }
    if (l.notes.length) out.push(`<text x="${x + 14}" y="${by + 4}" font-size="12">✎</text>`);
    out.push(`</g>`);
  });

  // 90 kV busbar
  out.push(`<line x1="16" y1="${busY}" x2="${width - 16}" y2="${busY}" stroke="${busColor}" stroke-width="6" stroke-linecap="round"${
    sub.bus_out ? ` stroke-dasharray="10 6"` : ""}><title>Jeu de barres ${sub.voltage_kv} kV${sub.bus_out ? " (consigné)" : ""}</title></line>`);
  out.push(`<text x="18" y="${busY - 8}" font-size="10" fill="#8a93a6">${sub.voltage_kv} kV</text>`);

  if (sub.kind === "interconnexion") {
    const x = width / 2;
    out.push(`<line x1="${x}" y1="${busY}" x2="${x}" y2="${busY + 26}" stroke="currentColor" stroke-width="2"/>`);
    out.push(`<text x="${x}" y="${busY + 44}" font-size="11" text-anchor="middle">Réseau extérieur · import ${fmtMw(sub.gen_mw ?? 0)}</text>`);
  } else {
    // Transformers then 20 kV load, generator for power plants
    const items: ("tr" | "gen")[] = [...trs.map(() => "tr" as const), ...(isGen ? ["gen" as const] : [])];
    const span = (width - 40) / Math.max(items.length, 1);
    items.forEach((kind, i) => {
      const x = 20 + span * i + span / 2;
      out.push(`<line x1="${x}" y1="${busY}" x2="${x}" y2="${busY + 30}" stroke="currentColor" stroke-width="2"/>`);
      const trOpen = kind === "tr" && trs[i].in_service === false;
      out.push(trOpen
        ? `<rect x="${x - 6}" y="${busY + 14}" width="12" height="12" fill="none" stroke="${STATUS_COLORS.simulee}" stroke-width="2"/><line x1="${x - 5}" y1="${busY + 25}" x2="${x + 8}" y2="${busY + 10}" stroke="${STATUS_COLORS.simulee}" stroke-width="2"/>`
        : `<rect x="${x - 6}" y="${busY + 14}" width="12" height="12" fill="currentColor"/>`);
      if (kind === "tr") {
        const t = trs[i];
        out.push(`<g><title>${esc(t.name)} ${esc(t.kv)} ${t.mva} MVA</title>`);
        out.push(`<circle cx="${x}" cy="${busY + 46}" r="13" fill="none" stroke="currentColor" stroke-width="2"/>`);
        out.push(`<circle cx="${x}" cy="${busY + 64}" r="13" fill="none" stroke="currentColor" stroke-width="2"/>`);
        out.push(`<text x="${x + 18}" y="${busY + 50}" font-size="10" font-weight="700">${esc(t.name)}</text>`);
        out.push(`<text x="${x + 18}" y="${busY + 62}" font-size="9" fill="#8a93a6">${esc(t.kv)}</text>`);
        out.push(`<text x="${x + 18}" y="${busY + 73}" font-size="9" fill="#8a93a6">${t.mva} MVA</text>`);
        out.push(`<line x1="${x}" y1="${busY + 77}" x2="${x}" y2="${busY + 100}" stroke="currentColor" stroke-width="2"/></g>`);
      } else {
        out.push(`<circle cx="${x}" cy="${busY + 56}" r="18" fill="none" stroke="#00b5e2" stroke-width="2.5"/>`);
        out.push(`<text x="${x}" y="${busY + 61}" font-size="14" font-weight="700" text-anchor="middle" fill="#00b5e2">G</text>`);
        out.push(`<text x="${x}" y="${busY + 92}" font-size="10" text-anchor="middle">${sub.is_source ? `${fmtMw(sub.gen_mw ?? 0)} / ${sub.source_mw} MW` : "à l'arrêt"}</text>`);
      }
    });
    if (!trs.length && !isGen && (sub.load_mw ?? 0) > 0) {
      // no transformer data (reference dataset): load drawn straight from the busbar
      const cx = width / 2;
      const served = sub.served_mw ?? 0;
      const lc = served < (sub.load_mw ?? 0) - 0.05 ? "#ff4d4d" : "currentColor";
      out.push(`<line x1="${cx}" y1="${busY}" x2="${cx}" y2="${busY + 60}" stroke="${lc}" stroke-width="2"/>`);
      out.push(`<path d="M${cx - 7} ${busY + 54} L${cx} ${busY + 66} L${cx + 7} ${busY + 54} Z" fill="${lc}"/>`);
      out.push(`<text x="${cx}" y="${busY + 84}" font-size="11" text-anchor="middle" fill="${lc}">Charge ${fmtMw(served)}${
        served < (sub.load_mw ?? 0) - 0.05 ? ` sur ${fmtMw(sub.load_mw ?? 0)}` : ""}</text>`);
    }
    if (trs.length && (sub.load_mw ?? 0) > 0) {
      const xs = items.map((_, i) => 20 + span * i + span / 2).filter((_, i) => items[i] === "tr");
      const y = busY + 100;
      const served = sub.served_mw ?? 0;
      const load = sub.load_mw ?? 0;
      const lc = load > 0 && served < load - 0.05 ? "#ff4d4d" : "currentColor";
      out.push(`<line x1="${Math.min(...xs) - 18}" y1="${y}" x2="${Math.max(...xs) + 18}" y2="${y}" stroke="currentColor" stroke-width="3"/>`);
      out.push(`<text x="${Math.min(...xs) - 18}" y="${y - 6}" font-size="9" fill="#8a93a6">20 kV</text>`);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      out.push(`<line x1="${cx}" y1="${y}" x2="${cx}" y2="${y + 34}" stroke="${lc}" stroke-width="2"/>`);
      out.push(`<path d="M${cx - 7} ${y + 28} L${cx} ${y + 40} L${cx + 7} ${y + 28} Z" fill="${lc}"/>`);
      out.push(`<text x="${cx}" y="${y + 56}" font-size="11" text-anchor="middle" fill="${lc}">Charge ${fmtMw(served)}${
        served < load - 0.05 ? ` sur ${fmtMw(load)} (délestage)` : ""}</text>`);
    }
  }

  const ink = opt.paper ? `color="#1f2937" fill="#1f2937"` : `fill="currentColor"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${FONT} ${ink}>${out.join("")}</svg>`;
  return { svg, width, height };
}

// ---------------------------------------------------------------- HTA (20 kV) schema of an isolated poste
const km = (a: Substation, b: Substation) => {
  const dy = (a.lat - b.lat) * 111;
  const dx = (a.lon - b.lon) * 111 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
};

/**
 * Drawn only when the poste is cut from the 90 kV network: its dead 90 kV busbar, its 20 kV busbar, the
 * neighbouring postes still supplied that take its load over through the HTA network (backend
 * constraints.hta_neighbours) and the balance need / takeover capacity. The HTA network itself is not modelled.
 */
export function htaSvg(sub: Substation, st: NetworkState, opt: SvgOptions = {}): { svg: string; width: number; height: number } | null {
  if (sub.kind !== "poste" || sub.security !== "non_alimente") return null;
  const subs = new Map(st.substations.map((s) => [s.id, s]));
  const b = sub.backup ?? null;
  const neighbours = (b?.hta_from ?? []).map((id) => subs.get(id)).filter((x): x is Substation => !!x);
  const width = 600;
  const top = opt.paper ? 40 : 0;
  const cx = width / 2;
  const busY = top + 150;                       // 20 kV busbar of the isolated poste
  const rows = Math.max(1, Math.ceil(neighbours.length / 2));
  const height = Math.max(busY + 80, busY - 50 + rows * 80) + 64;
  const dead = "#ff4d4d";
  const grey = "#8a93a6";
  const live = STATUS_COLORS.en_service;
  const take = !b || !neighbours.length ? dead : b.full ? "#16a34a" : "#f59e0b";
  const out: string[] = [];

  if (opt.paper) {
    out.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
    out.push(`<text x="20" y="26" font-size="15" font-weight="700">${esc(sub.name)} · reprise HTA (20 kV)</text>`);
    out.push(`<text x="${width - 20}" y="26" font-size="11" text-anchor="end" fill="#6b7280">${esc(human(st.at))}</text>`);
  }

  // why the poste is isolated: its 90 kV feeders
  const feeders = existingLines(st, sub.id).map((l) => {
    const other = l.from_id === sub.id ? l.to_id : l.from_id;
    return `${other} ${STATUS_LABELS[l.status].split(" (")[0].toLowerCase()}`;
  });
  const fText = feeders.length > 4 ? `${feeders.slice(0, 4).join(" · ")} · …` : feeders.join(" · ");
  out.push(`<text x="${cx}" y="${top + 14}" font-size="10" text-anchor="middle" fill="${grey}">Départs 90 kV : ${esc(fText || "aucun")}${
    sub.bus_out ? " · jeu de barres consigné" : ""}</text>`);

  // isolated poste: dead 90 kV busbar, transformers without voltage, 20 kV busbar fed back (or not) by the HTA network
  out.push(`<text x="${cx}" y="${top + 32}" font-size="12" font-weight="700" text-anchor="middle">${esc(sub.id)} · isolé</text>`);
  out.push(`<line x1="${cx - 90}" y1="${top + 44}" x2="${cx + 90}" y2="${top + 44}" stroke="${dead}" stroke-width="6" stroke-linecap="round" stroke-dasharray="10 6"><title>Jeu de barres 90 kV hors tension</title></line>`);
  out.push(`<text x="${cx + 96}" y="${top + 48}" font-size="10" fill="${dead}">90 kV hors tension</text>`);
  out.push(`<line x1="${cx}" y1="${top + 44}" x2="${cx}" y2="${top + 70}" stroke="${grey}" stroke-width="2" stroke-dasharray="3 3"/>`);
  out.push(`<circle cx="${cx}" cy="${top + 80}" r="10" fill="none" stroke="${grey}" stroke-width="2"/>`);
  out.push(`<circle cx="${cx}" cy="${top + 94}" r="10" fill="none" stroke="${grey}" stroke-width="2"/>`);
  const trs = sub.transformers?.length ? `${sub.transformers.length} transfo. 90/20 kV` : "90/20 kV";
  out.push(`<text x="${cx + 16}" y="${top + 90}" font-size="9" fill="${grey}">${esc(trs)} sans tension</text>`);
  out.push(`<line x1="${cx}" y1="${top + 104}" x2="${cx}" y2="${busY}" stroke="${grey}" stroke-width="2" stroke-dasharray="3 3"/>`);
  out.push(`<line x1="${cx - 90}" y1="${busY}" x2="${cx + 90}" y2="${busY}" stroke="${take}" stroke-width="6" stroke-linecap="round"><title>Jeu de barres 20 kV de ${esc(sub.id)}</title></line>`);
  out.push(`<text x="${cx - 88}" y="${busY - 8}" font-size="10" fill="${grey}">20 kV</text>`);

  // load to take over
  const need = b ? b.need_mw : sub.peak_load_mw || sub.load_mw || 0;
  out.push(`<line x1="${cx}" y1="${busY}" x2="${cx}" y2="${busY + 34}" stroke="${take}" stroke-width="2"/>`);
  out.push(`<path d="M${cx - 7} ${busY + 28} L${cx} ${busY + 40} L${cx + 7} ${busY + 28} Z" fill="${take}"/>`);
  out.push(`<text x="${cx}" y="${busY + 56}" font-size="11" text-anchor="middle">Charge ${fmtMw(need)}</text>`);

  // neighbouring postes still supplied, linked through the 20 kV network (dashed, as on the map)
  neighbours.forEach((n, i) => {
    const left = i % 2 === 0;
    const x0 = left ? 16 : width - 156;
    const y0 = busY - 50 + Math.floor(i / 2) * 80;
    const xm = x0 + 70;
    out.push(`<g><title>${esc(n.name)} : poste alimenté par le réseau 90 kV, reprise par le réseau HTA (20 kV)</title>`);
    out.push(`<text x="${xm}" y="${y0 - 8}" font-size="11" font-weight="700" text-anchor="middle">${esc(n.id)}</text>`);
    out.push(`<line x1="${x0 + 20}" y1="${y0}" x2="${x0 + 120}" y2="${y0}" stroke="${live}" stroke-width="4" stroke-linecap="round"/>`);
    out.push(`<text x="${x0 + 124}" y="${y0 + 3}" font-size="8" fill="${grey}">${left ? "90 kV" : ""}</text>`);
    out.push(`<line x1="${xm}" y1="${y0}" x2="${xm}" y2="${y0 + 14}" stroke="currentColor" stroke-width="1.5"/>`);
    out.push(`<circle cx="${xm}" cy="${y0 + 19}" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/>`);
    out.push(`<circle cx="${xm}" cy="${y0 + 27}" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/>`);
    out.push(`<line x1="${xm}" y1="${y0 + 32}" x2="${xm}" y2="${y0 + 44}" stroke="currentColor" stroke-width="1.5"/>`);
    out.push(`<line x1="${x0}" y1="${y0 + 44}" x2="${x0 + 140}" y2="${y0 + 44}" stroke="${live}" stroke-width="5" stroke-linecap="round"/></g>`);
    const [ax, ay] = [left ? x0 + 140 : x0, y0 + 44];
    const [bx, by] = [left ? cx - 90 : cx + 90, busY];
    out.push(`<path d="M${ax} ${ay} C${(ax + bx) / 2} ${ay}, ${(ax + bx) / 2} ${by}, ${bx} ${by}" fill="none" stroke="${take}" stroke-width="2.5" stroke-dasharray="2 5"><title>Reprise HTA (20 kV) ${esc(n.id)} → ${esc(sub.id)}</title></path>`);
    const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
    out.push(`<rect x="${mx - 5}" y="${my - 5}" width="10" height="10" fill="${take}"><title>Organe de manœuvre HTA fermé pour la reprise</title></rect>`);
    out.push(`<text x="${mx}" y="${my - 9}" font-size="9" text-anchor="middle" fill="${grey}">≈ ${Math.round(km(n, sub))} km</text>`);
  });
  if (!neighbours.length)
    out.push(`<text x="20" y="${busY + 4}" font-size="10" fill="${dead}">${b ? "Aucun poste voisin alimenté retenu" : "Pas de capacité de reprise connue"}</text>`);

  // balance
  const y = height - 46;
  if (b) {
    const season = b.season === "hiver" ? "hiver" : "été";
    out.push(`<text x="${cx}" y="${y}" font-size="11" text-anchor="middle">À reprendre ${fmtMw(b.need_mw)} · reprenable en ${season} ${fmtMw(b.backup_mw)}</text>`);
    out.push(`<text x="${cx}" y="${y + 16}" font-size="12" font-weight="700" text-anchor="middle" fill="${take}">${
      b.full ? "→ reprise totale possible par le réseau HTA" : `→ reprise partielle : déficit de ${fmtMw(b.deficit_mw)}`}</text>`);
  } else {
    out.push(`<text x="${cx}" y="${y + 8}" font-size="12" font-weight="700" text-anchor="middle" fill="${dead}">Charge coupée : ${fmtMw(need)} (aucune reprise HTA connue)</text>`);
  }
  out.push(`<text x="${cx}" y="${y + 32}" font-size="9" text-anchor="middle" fill="${grey}">Hypothèse : reprise par les postes voisins encore alimentés les plus proches ; le réseau HTA n'est pas modélisé.</text>`);

  const ink = opt.paper ? `color="#1f2937" fill="#1f2937"` : `fill="currentColor"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${FONT} ${ink}>${out.join("")}</svg>`;
  return { svg, width, height };
}

/** "HTA (20 kV) schema" block of the poste detail and popup: only for an isolated poste. */
export function htaBlock(sub: Substation, st: NetworkState): string {
  const d = htaSvg(sub, st);
  return d ? `<h5>Schéma HTA (20 kV) <small class="muted">poste isolé du réseau 90 kV</small></h5><div class="pop-svg">${d.svg}</div>` : "";
}

// ---------------------------------------------------------------- network schema
export interface NetworkSvgOptions extends SvgOptions {
  labels?: boolean;
  flows?: boolean;
  constraints?: boolean;
  dark?: boolean;
}

/** Constraints that can be placed on the drawing, in the order of their numbers. */
export const placedConstraints = (st: NetworkState) =>
  st.constraints.filter((c) => c.substation_ids.length || c.line_ids.length);

export function networkSvg(st: NetworkState, opt: NetworkSvgOptions = {}): { svg: string; width: number; height: number } {
  const subs = new Map(st.substations.map((s) => [s.id, s]));
  const lines = existingLines(st).concat(st.lines.filter((l) => l.status === "projet"));
  const pts = [...st.substations.filter((s) => s.active || s.kind !== "interconnexion").map((s) => [s.lat, s.lon]),
    ...lines.flatMap((l) => l.geometry)];
  const lat0 = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const xs = pts.map((p) => p[1] * k);
  const ys = pts.map((p) => -p[0]);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const mapH = 760;
  const scale = (mapH - 80) / (maxY - minY);
  const mapW = Math.round((maxX - minX) * scale + 120);
  const top = opt.paper ? 56 : 0;
  const P = (lat: number, lon: number): [number, number] => [60 + (lon * k - minX) * scale, top + 40 + (-lat - minY) * scale];
  const showC = opt.constraints !== false;
  const cons = showC ? placedConstraints(st) : [];
  const sideW = showC ? 380 : 0;
  const width = mapW + sideW;
  const height = Math.max(mapH + top, top + 60 + cons.length * 34);
  const ink = opt.dark ? "#e5e7eb" : "#1f2937";
  const out: string[] = [];
  const critical = new Set(st.analysis.critical_lines.map((c) => c.line_id));

  out.push(`<rect width="100%" height="100%" fill="${opt.dark ? "#0e1117" : "#ffffff"}"/>`);
  if (opt.paper) {
    out.push(`<text x="24" y="30" font-size="18" font-weight="700">Schéma du réseau HTB — état au ${esc(human(st.at))}</text>`);
    out.push(`<text x="24" y="48" font-size="11" fill="#6b7280">${st.is_forecast ? "Prévisionnel (programme de travaux importé)" : "Historique (base de données)"} · données de démonstration anonymisées</text>`);
  }

  for (const l of lines) {
    const d = l.geometry.map((g, i) => `${i ? "L" : "M"}${P(g[0], g[1]).map((v) => v.toFixed(1)).join(" ")}`).join("");
    const sea = l.tech === "hvdc" || l.tech === "sous-marin";
    const color = l.status === "en_service" && sea ? "#4d8dff" : STATUS_COLORS[l.status];
    const dash = { consignee: "9 6", simulee: "4 5", projet: "2 7", defaut: "", degrade: "12 4", en_service: sea ? "10 6" : l.sim_closed ? "14 4" : "", deposee: "2 6", ouverte: "1 6" }[l.status];
    if (critical.has(l.id)) out.push(`<path d="${d}" fill="none" stroke="#facc15" stroke-opacity=".35" stroke-width="12"/>`);
    out.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${OPEN.includes(l.status) ? 4.5 : l.status === "ouverte" ? 2 : 3}"${dash ? ` stroke-dasharray="${dash}"` : ""}><title>${esc(l.name)} — ${esc(STATUS_LABELS[l.status])}</title></path>`);
    const [a, b] = [P(...l.geometry[0]), P(...l.geometry[l.geometry.length - 1])];
    const longEnough = Math.hypot(a[0] - b[0], a[1] - b[1]) > 55; // no label on short lines: they would overlap
    if (opt.flows && longEnough && l.flow_mw != null && Math.abs(l.flow_mw) >= 0.5) {
      const [x, y] = midpoint(l, P);
      const hot = (l.loading_pct ?? 0) >= 90;
      out.push(`<text x="${x.toFixed(1)}" y="${(y - 5).toFixed(1)}" font-size="10" text-anchor="middle" fill="${hot ? "#dc2626" : ink}" stroke="${opt.dark ? "#0e1117" : "#fff"}" stroke-width="3" paint-order="stroke"><title>${esc(l.name)} : ${fmtMw(l.flow_mw)}${l.loading_pct != null ? ` (${l.loading_pct} %)` : ""}</title>${fmtMw(l.flow_mw)}</text>`);
    }
  }

  // 20 kV takeover of the cut postes (dashed)
  for (const s of st.substations) {
    if (s.security !== "non_alimente" || !s.backup) continue;
    const [x2, y2] = P(s.lat, s.lon);
    for (const id of s.backup.hta_from) {
      const n = subs.get(id);
      if (!n) continue;
      const [x1, y1] = P(n.lat, n.lon);
      out.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${
        s.backup.full ? "#16a34a" : "#f59e0b"}" stroke-width="2" stroke-dasharray="2 5"><title>Reprise HTA (20 kV) ${esc(n.id)} → ${esc(s.id)}</title></line>`);
    }
  }

  for (const s of st.substations) {
    if (!s.active && s.kind === "interconnexion") continue;
    const [x, y] = P(s.lat, s.lon);
    const fill = !s.active ? "none" : s.kind === "poste" ? SECURITY_COLORS[s.security ?? "securise"] : s.kind === "interconnexion" ? "#4d8dff" : "#00b5e2";
    const r = s.kind === "poste" ? 6 : 8;
    out.push(`<g data-sub="${esc(s.id)}" style="cursor:pointer"><title>${esc(s.name)}${s.security ? ` — ${SECURITY_LABELS[s.security]}` : ""}</title>`);
    out.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${fill}" stroke="${s.active ? ink : "#a78bfa"}" stroke-width="1.6"/>`);
    if (opt.labels !== false)
      out.push(`<text x="${(x + 10).toFixed(1)}" y="${(y + 4).toFixed(1)}" font-size="11" font-weight="600" stroke="${opt.dark ? "#0e1117" : "#fff"}" stroke-width="3" paint-order="stroke">${esc(s.id)}</text>`);
    out.push(`</g>`);
  }

  // numbered constraint markers + list on the right ("popups" of the exported drawing)
  cons.forEach((c, i) => {
    const [x, y] = anchor(c, st, subs, P);
    const col = LEVEL_COLORS[c.level];
    out.push(`<g><title>${esc(c.message)}</title><circle cx="${(x + 12).toFixed(1)}" cy="${(y - 12).toFixed(1)}" r="9" fill="${col}" stroke="${opt.dark ? "#0e1117" : "#e5e7eb"}" stroke-width="1.5"/>`);
    out.push(`<text x="${(x + 12).toFixed(1)}" y="${(y - 8.5).toFixed(1)}" font-size="10" font-weight="700" text-anchor="middle" fill="#fff">${i + 1}</text></g>`);
  });
  if (showC) {
    const x0 = mapW + 10;
    out.push(`<line x1="${mapW}" y1="${top + 10}" x2="${mapW}" y2="${height - 10}" stroke="${ink}" stroke-opacity=".15"/>`);
    out.push(`<text x="${x0}" y="${top + 30}" font-size="13" font-weight="700">Contraintes (${cons.length})</text>`);
    if (!cons.length) out.push(`<text x="${x0}" y="${top + 54}" font-size="11" fill="#16a34a">Aucune contrainte à cette date.</text>`);
    cons.forEach((c, i) => {
      const y = top + 56 + i * 34;
      out.push(`<circle cx="${x0 + 9}" cy="${y - 4}" r="9" fill="${LEVEL_COLORS[c.level]}"/>`);
      out.push(`<text x="${x0 + 9}" y="${y - 0.5}" font-size="10" font-weight="700" text-anchor="middle" fill="#fff">${i + 1}</text>`);
      out.push(`<text x="${x0 + 24}" y="${y - 2}" font-size="11" font-weight="700">${esc(CONSTRAINT_ICONS[c.type] ?? "")} ${esc(c.title)}</text>`);
      out.push(`<text x="${x0 + 24}" y="${y + 11}" font-size="9.5" fill="#6b7280">${esc(clip(c.message, 66))}</text>`);
    });
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${FONT} fill="${ink}">${out.join("")}</svg>`;
  return { svg, width, height };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function midpoint(l: LineState, P: (lat: number, lon: number) => [number, number]): [number, number] {
  return P(...lineMid(l));
}

function anchor(c: Constraint, st: NetworkState, subs: Map<string, Substation>, P: (lat: number, lon: number) => [number, number]): [number, number] {
  const s = subs.get(c.substation_ids[0]);
  if (s) return P(s.lat, s.lon);
  const l = st.lines.find((x) => x.id === c.line_ids[0]);
  return l ? midpoint(l, P) : [0, 0];
}

/** Lat/lon midpoint of a line (for map markers). */
export function lineMid(l: LineState): [number, number] {
  const g = l.geometry;
  if (g.length % 2) return g[(g.length - 1) / 2];
  const a = g[g.length / 2 - 1];
  const b = g[g.length / 2];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

/** Substations whose schema belongs in a report: those named by a constraint or touching a line out of normal regime. */
export function concernedSubstations(st: NetworkState, max = 12): Substation[] {
  const ids = new Set<string>();
  for (const c of st.constraints) c.substation_ids.forEach((i) => ids.add(i));
  for (const l of st.lines) if (OPEN.includes(l.status) || l.status === "degrade" || l.sim_closed) [l.from_id, l.to_id].forEach((i) => ids.add(i));
  return st.substations.filter((s) => ids.has(s.id) && s.kind !== "interconnexion").slice(0, max);
}

// ---------------------------------------------------------------- export helpers
export async function svgToPng(svg: string, width: number, height: number, scale = 2): Promise<string> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = new Image();
    await new Promise<void>((ok, ko) => {
      img.onload = () => ok();
      img.onerror = () => ko(new Error("Rendu SVG impossible"));
      img.src = url;
    });
    const c = document.createElement("canvas");
    c.width = Math.round(width * scale);
    c.height = Math.round(height * scale);
    const ctx = c.getContext("2d")!;
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    return c.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function download(data: Blob | string, filename: string) {
  const a = document.createElement("a");
  a.href = typeof data === "string" ? data : URL.createObjectURL(data);
  a.download = filename;
  a.click();
  if (typeof data !== "string") window.setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
