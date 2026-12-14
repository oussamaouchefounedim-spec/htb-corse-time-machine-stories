/** "ouverte": bouclage open in normal operation (not an outage). */
export type LineStatus = "en_service" | "degrade" | "consignee" | "defaut" | "projet" | "deposee" | "simulee" | "ouverte";
export type Security = "securise" | "n1_fragile" | "non_alimente";

export interface LineEventInfo {
  cause: string;
  start_ts: string;
  end_ts: string;
  source: "historique" | "previsionnel";
  regime: "continu" | "journalier";
  work_ref: string | null;
  note?: string | null;
  limit_pct?: number | null;
}

export interface LineState {
  id: string;
  name: string;
  from_id: string;
  to_id: string;
  voltage_kv: number;
  tech: string;
  length_km: number;
  capacity_mw: number;
  link_group: string | null;
  commissioned_at: string | null;
  decommissioned_at: string | null;
  geometry: [number, number][];
  status: LineStatus;
  event: LineEventInfo | null;
  /** Free-text annotations active at this date (never change the status). */
  notes: string[];
  /** Usable share of the capacity: 100 in service, <100 when degraded, 0 when open. */
  limit_pct: number;
  usable_mw: number;
  /** Active power, signed from from_id to to_id (MW). Null when the line is open. */
  flow_mw: number | null;
  flow_source: "mesure" | "estime" | null;
  loading_pct: number | null;
  /** Operating constraints written for this line (reference dataset), shown when it is opened. */
  constraint_texts: string[];
  /** Bouclage: line open in normal operation, closed on the operator's decision ("CLOSE:<id>" in simulation). */
  normally_open: boolean;
  /** Bouclage closed in the current simulation. */
  sim_closed: boolean;
  /** Bouclage: local production (MW) above which closing it is suggested. */
  close_above_mw: number | null;
  /** Per-line reactance; null/absent = global analysis.reactance_ohm_per_km. */
  reactance_ohm_per_km?: number | null;
}

export interface Transformer {
  id: string;
  name: string;
  kv: string;
  mva: number;
  in_service?: boolean;
}

export interface BackupCheck {
  need_mw: number;
  backup_mw: number;
  deficit_mw: number;
  season: "hiver" | "ete";
  full: boolean;
  /** Postes assumed to take the load over through the 20 kV network (nearest still supplied). */
  hta_from: string[];
}

export interface Substation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  voltage_kv: number;
  kind: "poste" | "centrale" | "hydro" | "interconnexion";
  source_mw: number;
  source_from: string | null;
  source_until: string | null;
  commissioned_at: string | null;
  active: boolean;
  is_source: boolean;
  security: Security | null;
  paths: number | null;
  decommissioned_at: string | null;
  load_mw: number;
  peak_load_mw: number;
  served_mw: number;
  gen_mw: number;
  transformers: Transformer[];
  /** 90 kV busbar opened in the simulation. */
  bus_out: boolean;
  /** Power the remaining transformers can deliver when some are opened (null = no limit). */
  transfo_cap_mw: number | null;
  backup_winter_mw?: number | null;
  backup_summer_mw?: number | null;
  /** Load other equipment can take over if the poste is cut, for the season of the date. */
  backup_mw: number | null;
  season: "hiver" | "ete";
  weekly_load: boolean;
  /** ISO week of the weekly load used (reference dataset: evening peak Q80, applied all week long). */
  load_week?: number;
  backup?: BackupCheck | null;
}

export type ConstraintType =
  | "non_alimente" | "delestage" | "n1" | "surcharge" | "charge_elevee"
  | "deficit" | "import" | "limitation" | "defaut" | "annotation" | "secours" | "consigne" | "bouclage";

export interface Constraint {
  id: string;
  type: ConstraintType;
  level: "critique" | "alerte" | "info";
  title: string;
  message: string;
  line_ids: string[];
  substation_ids: string[];
  values: Record<string, number | boolean>;
  /** Extra lines: "if X is lost too…", backup check, operating constraint texts. */
  details: string[];
}

export interface Kpis {
  lines_existing: number;
  lines_in_service: number;
  lines_out: number;
  km_out: number;
  postes: number;
  postes_securises: number;
  postes_fragiles: number;
  postes_non_alimentes: number;
  robustesse: number;
  import_mw: number;
  local_mw: number;
  lines_degraded: number;
  load_mw: number;
  shed_mw: number;
  overloads: number;
  load_factor: number;
  measured_transits: boolean;
}

export interface Alert {
  level: "critique" | "alerte" | "info";
  message: string;
  ids: string[];
  type: ConstraintType;
}

export interface Analysis {
  kpis: Kpis;
  critical_lines: { line_id: string; name: string; impacted: string[] }[];
  alerts: Alert[];
}

export interface NetworkState {
  at: string;
  now: string;
  is_forecast: boolean;
  substations: Substation[];
  lines: LineState[];
  analysis: Analysis;
  constraints: Constraint[];
}

/** GET /api/load/series — weekly forecast consumption (Q80 or seasonal profile). */
export interface LoadSeriesSubstation {
  id: string;
  name: string;
  mw: number[];
}

export interface LoadSeries {
  source: "weekly_q80" | "seasonal_profile";
  grain: "week";
  unit: "MW";
  label: string;
  caption: string;
  weeks: number[];
  total_mw: number[];
  substations: LoadSeriesSubstation[];
}

export interface Meta {
  now: string;
  min: string;
  max: string;
  statuses: Record<string, string>;
  counts: Record<string, number>;
  last_import: { filename: string; imported_at: string; rows_ok: number } | null;
  /** Label of the loaded dataset (demo or EDF reference workbook), shown in the badge. */
  dataset: string;
  /** Date the views open on when the dataset does not cover "today" (null = now). */
  default_at: string | null;
  compare_at: string | null;
  /** Before / after shortcuts of the Comparer view, specific to the loaded dataset. */
  compare_presets: { label: string; a: string; b: string }[];
  milestones: { at: string; label: string }[];
}

export interface DbEvent {
  id: number;
  line_id: string;
  start_ts: string;
  end_ts: string;
  status: string;
  source: "historique" | "previsionnel";
  regime: string;
  cause: string;
  work_ref: string | null;
  note: string | null;
  limit_pct: number | null;
}

export interface CompareResult {
  a: NetworkState;
  b: NetworkState;
  diff: { line_id: string; name: string; status_a: LineStatus; status_b: LineStatus }[];
  substation_diff: { id: string; name: string; security_a: Security | null; security_b: Security | null }[];
  kpi_delta: Record<keyof Kpis, number>;
}

export interface RiskWindow {
  start: string;
  end: string;
  severity: "critique" | "alerte";
  issues: { type: string; id: string; name: string; before: string; after: string }[];
  works: { work_ref: string; line_id: string; line_name: string; cause: string; start_ts: string; end_ts: string; regime: string }[];
  advice: string;
}

/** /api/loops/suggest: bouclages worth closing (decision support, nothing is applied). */
export interface LoopSuggestion {
  line_id: string;
  name: string;
  /** Simulation id to apply: "CLOSE:<line id>". */
  action: string;
  close_above_mw: number | null;
  effects: string[];
  /** New alerts the closure would bring. */
  watch: string[];
}

export interface LoopSuggestions {
  at: string;
  production_mw: number;
  problems: number;
  suggestions: LoopSuggestion[];
}

export interface SuggestResult {
  work_ref: string;
  start: string;
  end: string;
  current_conflicts: number;
  suggestions: { shift_days: number; start: string; end: string }[];
}

export interface ImportReport {
  filename: string;
  rows_total: number;
  rows_ok: number;
  rows_error: number;
  errors: { row: number | null; message: string }[];
  warnings: { row: number | null; message: string }[];
  replaced: boolean;
  batch_id: number | null;
}

export type LayerKey =
  | "lignes" | "postes" | "noms" | "transformateurs" | "transits" | "contraintes" | "annotations" | "fragilites" | "reprise_hta";

export type MapDisplayMode = "intelligent" | "simplifie" | "detaille" | "personnalise";

/** GET /api/config: what the browser may know of config/app.config.json. */
export interface AppConfig {
  app: { title: string; subtitle: string; logo: string; default_theme: "dark" | "light"; demo_badge: string };
  map: {
    bounds: [[number, number], [number, number]];
    /** Pan limit (Sardinia + Tuscany). Initial fit stays on `bounds` (Corsica). */
    max_bounds?: [[number, number], [number, number]];
    tiles_url: string;
    tiles_attribution: string;
    labels_min_zoom: number;
    min_zoom?: number;
    max_zoom?: number;
    decluttering?: {
      cluster_radius_px: number;
      zoom_overview_max: number;
      zoom_detail_min: number;
      max_labels_per_viewport: number;
      collision_padding_px: number;
      label_debounce_ms: number;
      default_display_mode: MapDisplayMode;
      label_priority: { critical: number; attention: number; source: number; standard: number };
    };
  };
  statuses: Record<LineStatus, { label: string; color: string }>;
  layers: Record<LayerKey, { label: string; visible: boolean }>;
  analysis: { overload_pct: number; high_load_pct: number; max_scenarios: number; transformer_power_factor?: number };
  line_types?: Record<string, LineType>;
  planner?: { neighbours: number; max_km: number; detour_factor: number };
  security: { write_protected: boolean; admin_enabled: boolean; max_upload_mb: number; allowed_upload_extensions: string[] };
  export: { document_title: string; organisation: string };
  /** « Proposer une stratégie » with the AI: on when the server has an OpenAI key (the key never reaches the browser). */
  ai: { enabled: boolean; model: string; provider: string };
  /** 3D relief view and relief risk thresholds (team assumption, not EDF data). */
  relief?: ReliefConfig;
}

export interface ReliefConfig {
  enabled: boolean;
  dem_url: string;
  dem_attribution: string;
  /** Satellite imagery of the 3D view (true colours), and the background shown first. */
  imagery_url: string;
  imagery_attribution: string;
  default_basemap?: "satellite" | "plan";
  /** TileJSON of vector tiles with an OpenMapTiles "building" footprint layer. Empty = none. */
  buildings_url?: string;
  /** Zoom of the elevation tiles used to compute altitudes (9 ≈ 220 m per pixel in Corsica; results cached in the browser). */
  dem_zoom: number;
  dem_max_zoom: number;
  exaggeration: number;
  pitch: number;
  icing_altitude_m: number;
  access_altitude_m: number;
  sample_km: number;
  winter_months: number[];
}

export interface LineType {
  label: string;
  voltages_kv: number[];
  capacity_mw: number;
  reactance_ohm_per_km: number | null;
  cost_keur_per_km: number;
}

/** A strategy of the Simulation tab, saved in the browser: a name, an instant and the changes simulated (`out` ids of /api/state). */
export interface Scenario {
  id: string;
  name: string;
  out: string[];
  created_at: string;
  /** Instant the strategy was saved for (older entries: created_at). */
  at?: string;
  /** Why it was proposed (AI rationale or simulator reasons), shown as a tooltip. */
  note?: string;
}

/** Figures of POST /api/scenarios/compare (reference and each scenario). */
export interface ScenarioSummary {
  robustesse: number;
  postes_non_alimentes: number;
  postes_n1_fragiles: number;
  load_mw: number;
  shed_mw: number;
  hta_deficit_mw: number;
  overloads: number;
  max_loading_pct: number | null;
  critical_constraints: number;
}

/** Transit of one line before / after a change (magnitudes in MW, a line out of service carries 0). */
export interface FlowChange {
  line_id: string;
  name: string;
  before_mw: number;
  after_mw: number;
  delta_mw: number;
  before_pct: number | null;
  after_pct: number | null;
  status: LineStatus;
}

export interface ScenarioResult {
  id: string;
  name: string;
  out: string[];
  summary: ScenarioSummary;
  delta: Partial<Record<keyof ScenarioSummary, number>>;
  new_cut: string[];
  restored: string[];
  new_fragile: string[];
  new_constraints: string[];
  /** Lines whose transit changes most compared with the reference. */
  flow_changes: FlowChange[];
}

export interface ScenarioComparison {
  at: string;
  is_forecast: boolean;
  reference: ScenarioSummary;
  scenarios: ScenarioResult[];
  best_id: string | null;
}

/** POST /api/strategies/propose: manoeuvres (close bouclages, close again simulated openings) found by graph search. */
export interface Proposal {
  ok: boolean;
  at: string;
  name: string;
  /** Full simulation to show: the current `out` minus `removed`, plus `actions`. */
  out: string[];
  actions: string[];
  removed: string[];
  reasons: string[];
  /** Constraint messages that motivated the search (cut postes, N-1, shedding, overloads, heavy loading). */
  problems: string[];
  evaluated: number;
  before: ScenarioSummary;
  after: ScenarioSummary | null;
  /** Who found the proposal kept: the graph search or the AI (verified by the simulator either way). */
  source: "graphe" | "ia";
  /** AI rationale of the strategy kept (null for the graph search). */
  rationale: string | null;
  /** Only when the AI was asked. */
  ai: AiReport | null;
  /** Only when the AI was asked: what the graph search found on its own, shown even when the AI wins. */
  graph: GraphReport | null;
}

/** Result of the graph search alone (`chosen`: it is also the proposal kept). */
export interface GraphReport {
  ok: boolean;
  chosen: boolean;
  out: string[];
  after: ScenarioSummary | null;
  reasons: string[];
}

/** What the AI proposed and what the simulator said about each strategy. */
export interface AiReport {
  requested: boolean;
  used: boolean;
  model: string;
  analysis: string;
  error: string | null;
  strategies: {
    actions: string[];
    labels: string[];
    rationale: string;
    accepted: boolean;
    /** "vérifiée par le simulateur", or why it was rejected. */
    verdict: string;
    after: ScenarioSummary | null;
  }[];
}

export interface ConnectionDraft {
  id?: string;
  from_id: string;
  to_id: string;
  from_name?: string;
  to_name?: string;
  tech: string;
  length_km: number;
  capacity_mw: number;
  voltage_kv: number;
  cost_keur?: number;
}

export interface ConnectionOption {
  kind: "antenna" | "double" | "cut_in";
  n1_fragile: boolean;
  securise: boolean;
  paths: number;
  security: Security | null;
  km: number;
  cost_keur: number;
  create: ConnectionDraft[];
  decommission: { id: string; name: string }[];
  summary: ScenarioSummary;
  delta: Partial<Record<keyof ScenarioSummary, number | null>>;
  reasons: string[];
}

export interface ConnectionSuggestion {
  at: string;
  substation_id: string;
  options: ConnectionOption[];
  none_securise: boolean;
  message: string | null;
}

export interface HistoryHint {
  id: number;
  action: string;
  label: string;
}

export interface HistoryState {
  undo: HistoryHint | null;
  redo: HistoryHint | null;
}

/** POST /api/review: Contre-expertise of a strategy (backend/app/review.py). */
export type ReviewKind = "verifie" | "hypothese" | "manquant";
export interface ReviewFinding {
  id: string;
  category: "electrique" | "meteo" | "qualite" | "n1" | "hta" | "travaux" | "feu" | "terrain";
  kind: ReviewKind;
  severity: "haute" | "moyenne" | "basse" | null;
  /** Detection rule that fired. */
  rule: string;
  limitations: string[];
  /** Information that would settle the question (empty if none). */
  missing: string;
  affected: { elements: string[]; period: string };
  title: string;
  /** Very short label shown as a callout on the 3D map. */
  tag: string;
  message: string;
  why: string;
  verify: string;
  evidence: { label: string; value: string }[];
  line_ids: string[];
  substation_ids: string[];
  source: { name: string; nature: string; url?: string; retrieved_at?: string; period?: string; resolution?: string };
  confidence: string;
}
export interface ReviewWeatherPoint {
  name: string;
  grid_elevation: number | null;
  postes: string[];
  max_km: number;
  days: number;
  years: [number, number];
  gust_max_kmh: number | null;
  gust_days: number;
  gust_freq: number;
  snow_days: number;
  frost_days: number;
  observed: Record<string, number | null> | null;
}
export interface Review {
  strategy: { name: string; out: string[]; changes: string[] };
  at: string;
  is_forecast: boolean;
  generated_at: string;
  study: ScenarioSummary;
  tests: { id: string; label: string; holds: boolean; changes: string[]; line_ids: string[]; substation_ids: string[] }[];
  model_check: { at: string; same_instant: boolean; lines: number; median_gap_pct: number;
    worst: { line_id: string; name: string; measured_mw: number; model_mw: number; gap_pct: number }[] } | null;
  weather: { status: string; source: string; url: string; retrieved_at?: string; years?: [number, number]; points: ReviewWeatherPoint[] };
  findings: ReviewFinding[];
  counts: Record<ReviewKind, number>;
  reference: ScenarioSummary;
  data_version: { dataset: string; last_import: { id: number; imported_at: string } | null };
  focus: { id: string; name: string; critical: boolean }[];
  works: { work_ref: string | null; line: string; line_id: string; start: string; end: string; status: string }[];
  observations: ReviewObservation[];
  sources: ReviewSource[];
  summary: { sources_ok: string[]; sources_unavailable: string[]; limitations: string[] };
}
export interface ReviewObservation {
  source: string; url: string; retrieved_at: string; date: string; location: string; resolution: string; nature: string;
  postes: string[]; values: Record<string, string | number | null>;
}
export interface ReviewSource {
  name: string; status: string; url?: string; retrieved_at?: string | null; licence?: string; used_for?: string; version?: string; internal?: boolean;
}
/** « Prévision et optimisation du réseau » (POST /api/forecast/plan): one entry per ISO week of the period. */
export type WeekStatus = "ok" | "change" | "none";
export interface WeekRisk {
  at: string;
  level: Constraint["level"];
  /** Critical and not N-1 alone (poste cut, load shed, overload…): highlighted on the timeline. */
  serious: boolean;
  type: string;
  title: string;
  message: string;
  line_ids: string[];
  substation_ids: string[];
}
export interface WeekChange {
  action: string;
  label: string;
  /** "fermer" = close a bouclage from this week on; "rouvrir" = back to normal operation. */
  kind: "fermer" | "rouvrir";
  at: string;
}
export interface WeekPlanWeek {
  week: string;
  start: string;
  end: string;
  status: WeekStatus;
  reason: string;
  /** Instants considered (daily peaks + every network change) and distinct networks actually evaluated. */
  instants: number;
  evaluated: number;
  checked: string[];
  /** Most constraining instant of the reference network; map_at = the same instant as the map can show it. */
  worst_at: string;
  worst_label: string;
  map_at: string;
  risks: WeekRisk[];
  reference: ScenarioSummary;
  /** Configuration of the week (simulation ids, CLOSE:<bouclage>); [] = normal operation. */
  config: string[];
  changes: WeekChange[];
  recommended: {
    actions: string[];
    labels: string[];
    effective_from: string;
    effective_until: string;
    first_needed_at: string;
    first_needed_label: string;
    after: ScenarioSummary;
    reasons: string[];
  } | null;
  rejected: { actions: string[]; labels: string[]; why: string }[];
  variants_tested: number;
}
export interface WeekPlan {
  start: string;
  end: string;
  weeks: WeekPlanWeek[];
  counts: Record<WeekStatus, number>;
  labels: Record<WeekStatus, string>;
  first_critical: WeekRisk | null;
  evaluations: number;
  duration_s: number;
  method: Record<"demand" | "instants" | "transits" | "variants" | "ranking", string>;
}
