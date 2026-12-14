import type { LoadSeries } from "./types";
import { esc, mw } from "./format";

const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const ISLAND = "";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function parseLocal(ts: string): Date {
  const [d, t = "00:00"] = ts.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  return new Date(y, m - 1, day, hh || 0, mm || 0);
}

/** ISO week (1–53) of a naive local timestamp. */
export function isoWeek(ts: string): number {
  const d = parseLocal(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const week1 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
}

/** ISO week-year (the year of the Thursday of that week). */
export function isoYear(ts: string): number {
  const d = parseLocal(ts);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  return d.getFullYear();
}

/** Thursday 19:00 of an ISO week — evening peak hour of the forecast. */
export function thursdayOfIsoWeek(year: number, week: number): string {
  const jan4 = new Date(year, 0, 4);
  const monday = new Date(year, 0, 4 - ((jan4.getDay() + 6) % 7) + (week - 1) * 7);
  const thu = new Date(monday);
  thu.setDate(monday.getDate() + 3);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${thu.getFullYear()}-${p(thu.getMonth() + 1)}-${p(thu.getDate())}T19:00`;
}

function css(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

type Pt = { x: number; y: number };

/** Next 1–2–5–6–8 scale above v, so the Y axis reads 0 / 300 / 600 rather than 0 / 271 / 543. */
function niceCeiling(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const f = v / base;
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((s) => s + 1e-9 >= f) ?? 10;
  return step * base;
}

/** Catmull-Rom spline through every weekly point, converted to cubics. Control Y is clamped so the curve stays in the plot. */
function traceSmooth(ctx: CanvasRenderingContext2D, pts: Pt[], yMin: number, yMax: number) {
  if (!pts.length) return;
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 1) return;
  if (pts.length === 2) {
    ctx.lineTo(pts[1].x, pts[1].y);
    return;
  }
  const clampY = (y: number) => Math.min(yMax, Math.max(yMin, y));
  const at = (i: number) => pts[Math.max(0, Math.min(pts.length - 1, i))];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    ctx.bezierCurveTo(
      p1.x + (p2.x - p0.x) / 6, clampY(p1.y + (p2.y - p0.y) / 6),
      p2.x - (p3.x - p1.x) / 6, clampY(p2.y - (p3.y - p1.y) / 6),
      p2.x, p2.y,
    );
  }
}

/**
 * Weekly consumption chart in the Explorer sheet.
 * Clicking a week moves the time cursor to that week's Thursday 19:00.
 */
export class LoadChart {
  private data?: LoadSeries;
  private subId = ISLAND;
  private week = 1;
  private hover?: number;
  private readonly onWeek: (week: number) => void;
  private readonly onSub?: (id: string) => void;

  constructor(onWeek: (week: number) => void, onSub?: (id: string) => void) {
    this.onWeek = onWeek;
    this.onSub = onSub;
    $("load-sub").addEventListener("change", () => {
      this.subId = ($("load-sub") as HTMLSelectElement).value;
      this.draw();
      this.onSub?.(this.subId);
    });
    const canvas = $<HTMLCanvasElement>("load-chart");
    canvas.addEventListener("mousemove", (e) => this.onMove(e));
    canvas.addEventListener("mouseleave", () => {
      this.hover = undefined;
      $("load-tip").classList.add("hidden");
      this.draw();
    });
    canvas.addEventListener("click", (e) => {
      const i = this.indexAt(e);
      if (i != null && this.data) this.onWeek(this.data.weeks[i]);
    });
    new MutationObserver(() => this.draw()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  setData(data: LoadSeries) {
    this.data = data;
    const sel = $<HTMLSelectElement>("load-sub");
    const keep = this.subId;
    sel.innerHTML = `<option value="${ISLAND}">Île entière</option>` +
      data.substations.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
    sel.value = data.substations.some((s) => s.id === keep) ? keep : ISLAND;
    this.subId = sel.value;
    $("load-caption").textContent = data.caption;
    $("load-card").classList.toggle("hidden", !data.weeks.length || !data.total_mw.some((v) => v > 0));
    this.draw();
  }

  setWeek(week: number) {
    this.week = week;
    this.draw();
  }

  /** Follow the poste selected on the map (island total if none). */
  followSubstation(id: string | null) {
    if (!this.data) return;
    const next = id && this.data.substations.some((s) => s.id === id) ? id : ISLAND;
    if (next === this.subId) return;
    this.subId = next;
    $<HTMLSelectElement>("load-sub").value = next;
    this.draw();
    this.onSub?.(this.subId);
  }

  /** Current poste of the chart (`""` = whole island). */
  get substationId() {
    return this.subId;
  }

  draw() {
    const data = this.data;
    const canvas = $<HTMLCanvasElement>("load-chart");
    if (!data?.weeks.length) return;
    const series = this.series();
    const idx = this.weekIndex(this.week);
    const cur = series[idx] ?? series[0];
    const peak = Math.max(...series);
    const trough = Math.min(...series);
    $("load-now").innerHTML = `<b>${mw(cur, 0)}</b>
      <span class="muted">${data.label} · sem. ${data.weeks[idx] ?? "—"}</span>
      <span class="muted">min ${mw(trough, 0)} · max ${mw(peak, 0)}</span>`;

    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight || 168;
    if (!w) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const padL = 44, padR = 12, padT = 10, padB = 22;
    const pw = Math.max(1, w - padL - padR);
    const ph = Math.max(1, h - padT - padB);
    const ymax = niceCeiling(Math.max(1, peak) * 1.05);
    const n = series.length;
    const xAt = (i: number) => padL + (n === 1 ? pw / 2 : (i / (n - 1)) * pw);
    const yAt = (v: number) => padT + ph - (v / ymax) * ph;
    const orange = css("--edf-orange", "#FE5815");
    const text = css("--text", "#e2e8f0");
    const muted = css("--muted", "#8a93a6");
    const line = css("--line", "rgba(255,255,255,.08)");

    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.font = "10px Inter, system-ui, sans-serif";
    ctx.fillStyle = muted;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const frac of [0, 0.5, 1]) {
      const y = yAt(ymax * frac);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      const tick = ymax * frac;
      ctx.fillText(tick >= 20 || Number.isInteger(tick) ? String(Math.round(tick)) : tick.toFixed(1), padL - 6, y);
    }

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    let lastLabel = -99;
    for (let i = 0; i < n; i++) {
      const d = parseLocal(thursdayOfIsoWeek(2026, data.weeks[i]));
      const m = d.getMonth();
      if (m === lastLabel) continue;
      lastLabel = m;
      ctx.fillText(MONTHS[m], xAt(i), padT + ph + 6);
    }

    const pts = series.map((v, i) => ({ x: xAt(i), y: yAt(v) }));
    const yMin = padT, yMax = padT + ph;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    ctx.beginPath();
    traceSmooth(ctx, pts, yMin, yMax);
    ctx.lineTo(pts[n - 1].x, yMax);
    ctx.lineTo(pts[0].x, yMax);
    ctx.closePath();
    ctx.fillStyle = orange + "33";
    ctx.fill();

    ctx.beginPath();
    traceSmooth(ctx, pts, yMin, yMax);
    ctx.strokeStyle = orange;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (idx >= 0) {
      const x = xAt(idx), y = yAt(series[idx]);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + ph);
      ctx.strokeStyle = text;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = orange;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = text;
      ctx.stroke();
    }

    if (this.hover != null && this.hover !== idx) {
      const x = xAt(this.hover), y = yAt(series[this.hover]);
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = text;
      ctx.fill();
    }
  }

  private series(): number[] {
    const data = this.data!;
    if (!this.subId) return data.total_mw;
    return data.substations.find((s) => s.id === this.subId)?.mw ?? data.total_mw;
  }

  private weekIndex(week: number): number {
    const weeks = this.data?.weeks ?? [];
    if (!weeks.length) return 0;
    const exact = weeks.indexOf(week);
    if (exact >= 0) return exact;
    return weeks.reduce((best, w, i) => Math.abs(w - week) < Math.abs(weeks[best] - week) ? i : best, 0);
  }

  private indexAt(e: MouseEvent): number | undefined {
    const data = this.data;
    if (!data?.weeks.length) return;
    const canvas = $<HTMLCanvasElement>("load-chart");
    const r = canvas.getBoundingClientRect();
    const padL = 44, padR = 12;
    const pw = Math.max(1, r.width - padL - padR);
    const x = e.clientX - r.left - padL;
    const n = data.weeks.length;
    const i = n === 1 ? 0 : Math.round((x / pw) * (n - 1));
    if (i < 0 || i >= n) return;
    return i;
  }

  private onMove(e: MouseEvent) {
    const i = this.indexAt(e);
    this.hover = i;
    this.draw();
    const tip = $("load-tip");
    if (i == null || !this.data) {
      tip.classList.add("hidden");
      return;
    }
    const week = this.data.weeks[i];
    const d = parseLocal(thursdayOfIsoWeek(2026, week));
    tip.classList.remove("hidden");
    tip.textContent = `Semaine ${week} · ${MONTHS[d.getMonth()]} · ${mw(this.series()[i], 1)}`;
    const canvas = $<HTMLCanvasElement>("load-chart");
    const box = canvas.getBoundingClientRect();
    const parent = canvas.parentElement!.getBoundingClientRect();
    tip.style.left = `${Math.min(box.right - parent.left - 8, Math.max(8, e.clientX - parent.left))}px`;
    tip.style.top = `${e.clientY - parent.top - 28}px`;
  }
}
