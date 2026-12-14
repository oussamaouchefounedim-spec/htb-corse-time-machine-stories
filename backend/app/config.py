"""Application settings, loaded from config/app.config.json (or the file named by HTB_CONFIG).

Everything a user may want to change (labels, colours, layers, thresholds, data paths, security)
lives in that JSON file, so the behaviour can be adapted without modifying the source code.
Environment variables override a few keys: APP_NOW, HTB_API_KEY, HTB_TRANSITS_DB, HTB_ADMIN_PASSWORD, HTB_AI_MODEL.
Secrets never go in the JSON: the AI key comes from OPENROUTER_API_KEY or OPENAI_API_KEY (environment, or the
git-ignored .env file at the repository root, read here for the AI variables only). The admin password is only
read from HTB_ADMIN_PASSWORD.
"""
import copy
import json
import os
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

DEFAULTS: dict = {
    "app": {"title": "HTB Corse · Time Machine", "subtitle": "", "logo": "/brand/logo.png",
            "default_theme": "dark", "demo_badge": "Données de démonstration"},
    "data": {"network_dir": "data/network", "forecast_file": "data/forecast/programme_travaux_2027_2029.csv",
             "history_start": "2023-01-01T00:00", "transits_db": "data/transits.sqlite", "transits_history_days": 120,
             "dataset": "auto", "reference_file": "data/private/reseau_et_contraintes_reference.xlsx"},
    "reference": {"label": "Jeu de référence EDF (anonymisé)", "sources": {}, "default_source_mw": 80,
                  "capacity_factor": 2.0, "min_capacity_mw": 60, "parallel_offset_deg": 0.004,
                  "positions": {}, "bouclages": []},
    "time": {"now": None, "timezone": "Europe/Paris"},
    "map": {"bounds": [[41.36, 8.55], [43.02, 9.58]], "tiles_url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
            "tiles_attribution": "© OpenStreetMap contributors", "labels_min_zoom": 8.5,
            "decluttering": {"cluster_radius_px": 38, "zoom_overview_max": 8.5, "zoom_detail_min": 10.5,
                             "max_labels_per_viewport": 40, "collision_padding_px": 4,
                             "label_debounce_ms": 120, "default_display_mode": "intelligent",
                             "label_priority": {"critical": 1000, "attention": 400, "source": 250, "standard": 100}}},
    # 3D relief view: open elevation tiles (Terrarium PNG, no key) and relief risk thresholds (our assumption,
    # not EDF data). Thresholds are compared with the altitude of postes and the highest point of each line.
    "relief": {"enabled": True,
               "dem_url": "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
               "dem_attribution": "Relief : Mapzen Terrarium (AWS Open Data)",
               "imagery_url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
               "imagery_attribution": "Imagerie © Esri, Maxar, Earthstar Geographics", "default_basemap": "satellite",
               "buildings_url": "https://tiles.openfreemap.org/planet",
               "dem_zoom": 9, "dem_max_zoom": 11, "exaggeration": 1.5, "pitch": 60,
               "icing_altitude_m": 800, "access_altitude_m": 600, "sample_km": 0.5},
    # Contre-expertise (review.py): stress tests, model vs measurements, weather context. Thresholds are the
    # team's assumption. Only these generic regional points are sent to Open-Meteo, never the postes.
    "review": {"stress": {"capacity_pct": -20, "load_pct": 10, "backup_pct": -10},
               "high_loading_pct": 80, "hta_margin_pct": 15, "measured_gap_pct": 30, "measured_gap_mw": 10,
               "weather_enabled": True, "weather_url": "https://archive-api.open-meteo.com/v1/archive",
               "weather_points": [{"name": "Nord", "lat": 42.6, "lon": 9.3}, {"name": "Centre (montagne)", "lat": 42.2, "lon": 9.1},
                                  {"name": "Ouest", "lat": 41.95, "lon": 8.8}, {"name": "Sud", "lat": 41.6, "lon": 9.1}],
               "climatology_years": 5, "window_days": 7, "timeout_s": 60,
               "gust_kmh": 70, "snow_cm": 1.0, "frost_c": -2, "vigilance_freq": 0.2,
               "forecast_url": "https://api.open-meteo.com/v1/forecast",
               "user_agent": "htb-corse-prototype/0.1 (demonstrateur)",
               "overlap_days": 2,
               "fire_enabled": True, "fire_url": "https://maps.effis.emergency.copernicus.eu/effis", "fire_layer": "mf010.fwi",
               "fire_bbox": [8.5, 41.3, 9.6, 43.1], "fire_px_deg": 0.01, "fire_forecast_days": 10, "fire_years": 3,
               "fire_high_class": 3, "fire_severe_class": 4,
               "terrain_enabled": True, "terrain_url": "https://api.open-meteo.com/v1/elevation",
               "terrain_tile_deg": 0.05, "terrain_step_deg": 0.005,
               "roads_enabled": True, "roads_url": "https://overpass-api.de/api/interpreter", "roads_tile_deg": 0.05,
               "road_far_m": 500, "access_altitude_m": 600, "external_budget_s": 20},
    "statuses": {},
    "layers": {},
    "analysis": {"overload_pct": 100, "import_dispatch_pct": 85, "high_load_pct": 90, "reactance_ohm_per_km": 0.4,
                 "hour_profile": [1.0] * 24, "month_profile": [1.0] * 12,
                 "winter_months": [11, 12, 1, 2, 3], "transformer_power_factor": 0.95,
                 "hta_neighbours": 2, "hta_max_km": 40, "weekly_load_continuous": True,
                 "max_scenarios": 6},
    "line_types": {
        "aerien": {"label": "Aérien", "voltages_kv": [90], "capacity_mw": 80,
                   "reactance_ohm_per_km": None, "cost_keur_per_km": 250},
        "souterrain": {"label": "Souterrain", "voltages_kv": [90], "capacity_mw": 80,
                       "reactance_ohm_per_km": None, "cost_keur_per_km": 800},
        "sous-marin": {"label": "Sous-marin (CA)", "voltages_kv": [90, 150, 200], "capacity_mw": 80,
                       "reactance_ohm_per_km": None, "cost_keur_per_km": 1500},
        "hvdc": {"label": "Courant continu (HVDC)", "voltages_kv": [150, 200], "capacity_mw": 80,
                 "reactance_ohm_per_km": None, "cost_keur_per_km": 2000},
    },
    "planner": {"neighbours": 5, "max_km": 60, "detour_factor": 1.15},
    "risks": {"max_shift_days": 45},
    "security": {"api_key": None, "max_upload_mb": 10, "allowed_upload_extensions": [".csv", ".xlsx"],
                 "cors_origins": ["http://localhost:5173"]},
    "export": {"document_title": "Rapport d'état du réseau HTB", "organisation": ""},
    "ai": {"enabled": True, "base_url": "https://api.openai.com/v1", "model": "gpt-5-mini",
           "openrouter_base_url": "https://openrouter.ai/api/v1", "openrouter_model": "openai/gpt-5-mini",
           "reasoning_effort": "low", "timeout_s": 60, "max_completion_tokens": 16000, "retries": 1, "max_calls_per_minute": 10,
           "max_strategies": 3, "max_actions": 4},
}

ENV_FILE_KEYS = ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "HTB_AI_MODEL")


def load_env_file(path: Path = ROOT / ".env") -> None:
    """KEY=VALUE lines of the git-ignored .env file, for the AI variables only; the real environment wins."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.strip().partition("=")
        if sep and key.strip() in ENV_FILE_KEYS and value.strip():
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env_file()


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in over.items():
        if k.startswith("_"):
            continue
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


@lru_cache(maxsize=1)
def settings() -> dict:
    path = Path(os.environ.get("HTB_CONFIG", ROOT / "config" / "app.config.json"))
    cfg = _merge(DEFAULTS, json.loads(path.read_text(encoding="utf-8"))) if path.exists() else copy.deepcopy(DEFAULTS)
    if os.environ.get("HTB_API_KEY"):
        cfg["security"]["api_key"] = os.environ["HTB_API_KEY"]
    if os.environ.get("HTB_TRANSITS_DB"):
        cfg["data"]["transits_db"] = os.environ["HTB_TRANSITS_DB"]
    return cfg


def path_setting(section: str, key: str) -> Path:
    """Resolve a path from the config, relative to the repository root."""
    p = Path(settings()[section][key])
    return p if p.is_absolute() else ROOT / p


def _public_ai(cfg: dict) -> dict:
    from . import ai          # late import: ai imports this module
    return {"enabled": ai.enabled(), "model": ai.model(), "provider": ai.PROVIDER_NAME[ai.provider()]}


def public_settings() -> dict:
    """What the browser may see (no secrets)."""
    cfg = settings()
    return {
        "app": cfg["app"], "map": cfg["map"], "statuses": cfg["statuses"], "layers": cfg["layers"],
        "analysis": {k: cfg["analysis"][k] for k in
                     ("overload_pct", "high_load_pct", "max_scenarios", "transformer_power_factor")},
        "line_types": cfg["line_types"], "planner": cfg["planner"],
        "relief": {**cfg["relief"], "winter_months": cfg["analysis"]["winter_months"]},
        "security": {"write_protected": bool(cfg["security"]["api_key"]),
                     "admin_enabled": bool(os.environ.get("HTB_ADMIN_PASSWORD")),
                     "max_upload_mb": cfg["security"]["max_upload_mb"],
                     "allowed_upload_extensions": cfg["security"]["allowed_upload_extensions"]},
        "export": cfg["export"],
        "ai": _public_ai(cfg),
    }
