import type {
  AppConfig, CompareResult, ConnectionSuggestion, DbEvent, HistoryHint, HistoryState, ImportReport, LoadSeries, LoopSuggestions, Meta, NetworkState, Proposal, RiskWindow, Scenario,
  Review, ScenarioComparison, SuggestResult, WeekPlan,
} from "./types";

/** API key for write endpoints (only when the server sets security.api_key). Kept for the browser session only. */
const KEY_STORE = "htb-api-key";

async function failure(r: Response): Promise<Error> {
  const body = await r.json().catch(() => ({ detail: r.statusText }));
  return new Error(typeof body.detail === "string" ? body.detail : r.statusText);
}

async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw await failure(r);
  return r.json() as Promise<T>;
}

/** POST that asks for the API key once if the server answers 401, then retries. */
async function post(path: string, body: BodyInit, json = false): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers: Record<string, string> = {};
    if (json) headers["Content-Type"] = "application/json";
    const key = sessionStorage.getItem(KEY_STORE);
    if (key) headers["X-API-Key"] = key;
    const r = await fetch(path, { method: "POST", body, headers, credentials: "include" });
    if (r.status === 401 && attempt === 0) {
      const k = window.prompt("Cette action est protégée. Saisissez la clé d'API :");
      if (!k) throw new Error("Clé d'API requise");
      sessionStorage.setItem(KEY_STORE, k);
      continue;
    }
    if (!r.ok) throw await failure(r);
    return r;
  }
  throw new Error("Clé d'API refusée");
}

export const api = {
  config: () => get<AppConfig>("/api/config"),
  meta: () => get<Meta>("/api/meta"),
  /** estimate = DC estimate even where measured transits exist (to compare with a simulation like for like). */
  state: (at: string, out: string[] = [], estimate = false) =>
    get<NetworkState>("/api/state", { at, out: out.join(","), estimate: estimate ? "true" : "" }),
  compare: (t1: string, t2: string) => get<CompareResult>("/api/compare", { t1, t2 }),
  lineEvents: (id: string) => get<DbEvent[]>(`/api/lines/${encodeURIComponent(id)}/events`),
  events: () => get<DbEvent[]>("/api/events"),
  loadSeries: () => get<LoadSeries>("/api/load/series"),
  risks: () => get<RiskWindow[]>("/api/forecast/risks"),
  suggest: (workRef: string) => get<SuggestResult>("/api/forecast/suggest", { work_ref: workRef }),
  loops: (at: string, out: string[] = []) => get<LoopSuggestions>("/api/loops/suggest", { at, out: out.join(",") }),
  /** Read only (nothing is written): plain POST, no API key. */
  async compareScenarios(at: string, scenarios: Scenario[]): Promise<ScenarioComparison> {
    const body = JSON.stringify({ at, scenarios: scenarios.map(({ id, name, out }) => ({ id, name, out })) });
    const r = await fetch("/api/scenarios/compare", { method: "POST", body, headers: { "Content-Type": "application/json" }, credentials: "include" });
    if (!r.ok) throw await failure(r);
    return r.json();
  },
  /** Contre-expertise of a strategy (read only): stress tests, model vs measurements, assumptions, weather. */
  async review(at: string, name: string, out: string[]): Promise<Review> {
    const r = await fetch("/api/review", { method: "POST", body: JSON.stringify({ at, name, out }),
      headers: { "Content-Type": "application/json" }, credentials: "include" });
    if (!r.ok) throw await failure(r);
    return r.json();
  },
  /** French Word report of the Contre-expertise, with the engineer's decisions (printed only, nothing is written). */
  async reviewReport(at: string, name: string, out: string[], decisions: Record<string, { status: string; note: string }>): Promise<Blob> {
    const r = await fetch("/api/review/report", { method: "POST", body: JSON.stringify({ at, name, out, decisions }),
      headers: { "Content-Type": "application/json" }, credentials: "include" });
    if (!r.ok) throw await failure(r);
    return r.blob();
  },
  /** Read only. With `ai` the server also asks the AI (paid call): it needs the API key when the server sets one. */
  async propose(at: string, out: string[], ai = false): Promise<Proposal> {
    return (await post("/api/strategies/propose", JSON.stringify({ at, out, ai }), true)).json();
  },
  /** « Prévision et optimisation du réseau »: week by week over at most one year (read only). */
  async forecastPlan(start: string, end: string): Promise<WeekPlan> {
    const r = await fetch("/api/forecast/plan", { method: "POST", body: JSON.stringify({ start, end }),
      headers: { "Content-Type": "application/json" }, credentials: "include" });
    if (!r.ok) throw await failure(r);
    return r.json();
  },
  async importFile(file: File, replace: boolean): Promise<ImportReport> {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("replace", String(replace));
    return (await post("/api/forecast/import", fd)).json();
  },
  /** Word report: the browser renders the SVG schemas to PNG and the server assembles the document. */
  async exportDocx(at: string, out: string[], networkPng: string, substationPngs: Record<string, string>): Promise<Blob> {
    const body = JSON.stringify({ at, out, network_png: networkPng, substation_pngs: substationPngs });
    return (await post("/api/export/docx", body, true)).blob();
  },
  async login(role: "admin" | "operator", password: string): Promise<{ role: string }> {
    const r = await fetch("/api/auth/login", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, password }),
    });
    if (!r.ok) throw await failure(r);
    return r.json();
  },
  async logout(): Promise<void> {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
  },
  me: () => get<{ role: "admin" | "operator" | null }>("/api/auth/me"),
  async adminJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(path, {
      method, credentials: "include",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw await failure(r);
    return r.status === 204 ? (undefined as T) : r.json();
  },
  suggestConnection: (id: string, at: string) =>
    api.adminJson<ConnectionSuggestion>("POST", `/api/admin/substations/${encodeURIComponent(id)}/suggest-connection?at=${encodeURIComponent(at)}`),
  applyConnection: (id: string, body: unknown) =>
    api.adminJson("POST", `/api/admin/substations/${encodeURIComponent(id)}/apply-connection`, body),
  history: () => api.adminJson<HistoryState>("GET", "/api/admin/history"),
  undo: () => api.adminJson<HistoryState & { undid?: HistoryHint }>("POST", "/api/admin/undo"),
  redo: () => api.adminJson<HistoryState & { redid?: HistoryHint }>("POST", "/api/admin/redo"),
};
