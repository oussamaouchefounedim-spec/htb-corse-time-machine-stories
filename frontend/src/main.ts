import "./styles.css";
import { api } from "./api";
import { Comparer } from "./compare";
import { Explorer } from "./explore";
import { applyStatusConfig, toMin } from "./format";
import { applyLayersParam, initLayers } from "./layers";
import { setMapConfig } from "./mapview";
import { Planning } from "./planning";
import { Dashboard } from "./dashboard";
import { SchemaView } from "./schemaview";
import { watchSelects } from "./selectmenu";
import type { AppConfig } from "./types";

type Mode = "explore" | "simulate" | "compare" | "planning" | "schema" | "dashboard";
const MODES: Mode[] = ["explore", "simulate", "compare", "planning", "schema", "dashboard"];
/** Explorer and Simulation share the map view. */
const viewOf = (mode: Mode) => (mode === "simulate" ? "explore" : mode);

/** Everything that can change without touching the code comes from config/app.config.json. */
function applyConfig(cfg: AppConfig) {
  applyStatusConfig(cfg);
  initLayers(cfg);
  setMapConfig(cfg.map);
  document.title = cfg.app.title;
  document.getElementById("app-title")!.textContent = cfg.app.title;
  // No subtitle or dataset badge in the bar any more: both stay readable in the title tooltip.
  const title = document.getElementById("app-title")!;
  title.title = [cfg.app.subtitle, cfg.app.demo_badge].filter(Boolean).join("\n");
  const logo = document.getElementById("brand-logo") as HTMLImageElement;
  if (cfg.app.logo) {
    logo.addEventListener("load", () => logo.classList.remove("hidden"));
    logo.addEventListener("error", () => logo.remove());
    logo.src = cfg.app.logo;
  }
  if (!localStorage.getItem("theme") && !new URLSearchParams(location.search).get("theme") && cfg.app.default_theme === "light")
    document.documentElement.dataset.theme = "light";
}

async function boot() {
  const [cfg, meta] = await Promise.all([api.config(), api.meta()]);
  applyConfig(cfg);
  watchSelects();
  if (meta.dataset) document.getElementById("app-title")!.title = [cfg.app.subtitle, meta.dataset].filter(Boolean).join("\n");
  const params = new URLSearchParams(location.search);
  if (params.get("layers") != null) applyLayersParam(params.get("layers")!);

  const explorer = new Explorer(meta, params.get("t") ?? meta.default_at ?? undefined, cfg.analysis.max_scenarios, cfg.ai);
  explorer.enable3D(cfg);
  const comparer = new Comparer(meta, params.get("a") ?? meta.compare_at ?? undefined, params.get("b") ?? meta.default_at ?? undefined);
  const planning = new Planning(meta);
  const schema = new SchemaView(() => ({ at: explorer.at, out: explorer.simulated }));
  const dashboard = new Dashboard(meta, cfg);
  // The Dashboard tab is always in the navigation bar (link ?mode=dashboard): 🔒 until the admin logs in,
  // the tab then shows the login form.
  dashboard.onRoleChange = (role) => {
    const tab = document.querySelector<HTMLElement>(".tabs [data-mode=dashboard]");
    tab?.classList.toggle("locked", role !== "admin");
    if (tab) tab.title = role === "admin" ? "Édition du réseau de référence (connecté en administrateur)"
      : "Édition du réseau de référence : connexion administrateur requise";
  };

  // Shareable URL: every view state is in the query string (null = removed).
  const updateUrl = (changes: Record<string, string | null>) => {
    const p = new URLSearchParams(location.search);
    for (const [k, v] of Object.entries(changes)) {
      if (v == null) p.delete(k);
      else p.set(k, v);
    }
    history.replaceState(null, "", `?${p.toString()}`);
  };
  explorer.onTimeChange = (t) => updateUrl({ t });
  explorer.onUrlChange = updateUrl;
  explorer.onReset = () => history.replaceState(null, "", "?mode=explore");
  comparer.onChange = (a, b) => updateUrl({ a, b });

  const setMode = (mode: Mode) => {
    document.querySelectorAll<HTMLElement>(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    document.querySelectorAll<HTMLElement>(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewOf(mode)}`));
    updateUrl({ mode });
    if (mode === "explore" || mode === "simulate") {
      explorer.setSimMode(mode === "simulate");
      explorer.drawDensity();
    }
    if (mode === "compare") comparer.show();
    if (mode === "planning") planning.show();
    if (mode === "schema") schema.show();
    document.body.classList.toggle("dash-mode", mode === "dashboard");
    if (mode === "dashboard") dashboard.show();
  };
  document.querySelectorAll<HTMLElement>(".tabs button").forEach((b) =>
    b.addEventListener("click", () => setMode(b.dataset.mode as Mode)),
  );
  await dashboard.refreshSession();

  explorer.onModeRequest = setMode;
  planning.onGoto = (at, subId) => {
    setMode("explore");
    explorer.setTime(toMin(at) + 60, true);
    if (subId) window.setTimeout(() => explorer.select("sub", subId, true), 300);
  };
  planning.onImported = () => {
    explorer.refreshEvents();
    explorer.load();
  };

  // Light / dark theme (saved in the browser)
  const themeBtn = document.getElementById("theme-toggle")!;
  const applyTheme = (light: boolean) => {
    if (light) document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    themeBtn.setAttribute("aria-checked", light ? "true" : "false");
    themeBtn.title = light ? "Passer en mode nuit" : "Passer en mode jour";
    themeBtn.setAttribute("aria-label", light ? "Thème jour. Activer le thème nuit" : "Thème nuit. Activer le thème jour");
    localStorage.setItem("theme", light ? "light" : "dark");
    explorer.drawDensity();
  };
  applyTheme(document.documentElement.dataset.theme === "light");
  themeBtn.addEventListener("click", () => applyTheme(document.documentElement.dataset.theme !== "light"));

  // A link with simulated changes opens the Simulation (older Explorer links included); the Explorer has none.
  const out = (params.get("out") ?? "").split(",").filter(Boolean);
  let mode = MODES.includes(params.get("mode") as Mode) ? (params.get("mode") as Mode) : "explore";
  if (out.length) {
    explorer.initSimulation(out);
    if (mode === "explore") mode = "simulate";
  }
  setMode(mode);
}

boot().catch((e) => {
  document.body.innerHTML = `<div class="fatal"><h2>Impossible de joindre l'API</h2><p>${String(e)}</p>
    <p>Lancez le backend : <code>cd backend &amp;&amp; .venv/Scripts/python -m uvicorn app.main:app --reload</code></p></div>`;
});
