"""Regional weather context for the study review (review.py), from Open-Meteo (historical reanalysis, no key).

Privacy: only a few fixed regional points of the config (`review.weather_points`, generic places on the
island) are sent to Open-Meteo, never the coordinates of the postes. Each poste is then matched to its
nearest regional point locally.

The study dates are often far in the future (programme of works), beyond any forecast: we give the
**normals** of the same calendar window (± window_days) over the last `climatology_years` full years, and
for a past date covered by the cache, the value observed that day (reanalysis). The history never changes,
so it is fetched once, cached on disk and warmed in the background when the server starts.
"""
import hashlib
import json
import logging
import math
import threading
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx

from .config import settings
from .db import DB_PATH

log = logging.getLogger(__name__)
SOURCE_NAME = "Open-Meteo, API historique (réanalyses ERA5 / ERA5-Land)"
SOURCE_URL = "https://open-meteo.com/en/docs/historical-weather-api"
DAILY = ("wind_gusts_10m_max", "snowfall_sum", "temperature_2m_min", "precipitation_sum")
_lock = threading.Lock()
_last_error: dict = {}                                 # cache file -> status of its last failed fetch


def cfg() -> dict:
    return settings()["review"]


def cache_dir() -> Path:
    return DB_PATH.parent / "cache"


def _years(today: date | None = None) -> tuple[int, int]:
    end = (today or date.today()).year - 1               # last full year of reanalysis
    return end - cfg()["climatology_years"] + 1, end


def _cache_file(y0: int, y1: int) -> Path:
    key = json.dumps([cfg()["weather_url"], cfg()["weather_points"], y0, y1, DAILY], sort_keys=True)
    return cache_dir() / f"weather_{hashlib.sha1(key.encode()).hexdigest()[:12]}.json"


def _fetch(y0: int, y1: int) -> dict:
    pts = cfg()["weather_points"]
    params = {
        "latitude": ",".join(f"{p['lat']:.2f}" for p in pts),
        "longitude": ",".join(f"{p['lon']:.2f}" for p in pts),
        "start_date": f"{y0}-01-01", "end_date": f"{y1}-12-31",
        "daily": ",".join(DAILY), "timezone": "Europe/Paris",
    }
    r = httpx.get(cfg()["weather_url"], params=params, timeout=cfg()["timeout_s"])
    r.raise_for_status()
    data = r.json()
    data = data if isinstance(data, list) else [data]
    if len(data) != len(pts) or any("daily" not in d for d in data):
        raise ValueError("réponse Open-Meteo inattendue")
    return {
        "retrieved_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "years": [y0, y1],
        "points": [{**p, "grid_lat": d.get("latitude"), "grid_lon": d.get("longitude"), "grid_elevation": d.get("elevation"),
                    "daily": {k: d["daily"].get(k) for k in ("time", *DAILY)}} for p, d in zip(pts, data)],
    }


def load(fetch: bool = True) -> tuple[dict | None, str]:
    """(data, status): status = "ok", "disabled" or "offline: <reason>". Reads the disk cache, fetches if missing."""
    if not cfg()["weather_enabled"]:
        return None, "disabled"
    y0, y1 = _years()
    path = _cache_file(y0, y1)
    if not fetch:                                      # cache only: never wait behind a download in progress
        try:
            return json.loads(path.read_text(encoding="utf-8")), "ok"
        except (OSError, ValueError):
            return None, _last_error.get(str(path), "offline: récupération en cours (délai dépassé), relancer la revue dans un instant")
    with _lock:
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8")), "ok"
            except (OSError, ValueError):
                pass
        if not fetch:
            return None, "offline: récupération en cours (délai dépassé), relancer la revue dans un instant"
        try:
            data = _fetch(y0, y1)
        except (httpx.HTTPError, ValueError, OSError) as e:
            log.warning("weather fetch failed: %s", type(e).__name__)
            _last_error[str(path)] = f"offline: {type(e).__name__}"
            return None, f"offline: {type(e).__name__}"
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(data), encoding="utf-8")
        except OSError:
            pass                                       # still usable for this request
        return data, "ok"


def warm_in_background() -> None:
    """Fill the cache when the server starts, so the first review does not wait (no effect if already cached)."""
    if cfg()["weather_enabled"]:
        threading.Thread(target=load, name="weather-warm", daemon=True).start()


FORECAST_NAME = "Open-Meteo, API de prévision (modèles Météo-France et ECMWF)"
FORECAST_URL = "https://open-meteo.com/en/docs"
FORECAST_DAYS = 16


def _fetch_forecast() -> dict:
    from . import extsrc
    pts = cfg()["weather_points"]
    params = {"latitude": ",".join(f"{p['lat']:.2f}" for p in pts), "longitude": ",".join(f"{p['lon']:.2f}" for p in pts),
              "daily": ",".join(DAILY), "forecast_days": FORECAST_DAYS, "timezone": "Europe/Paris"}
    with extsrc.client() as c:
        r = c.get(cfg()["forecast_url"], params=params)
    r.raise_for_status()
    data = r.json()
    data = data if isinstance(data, list) else [data]
    if len(data) != len(pts) or any("daily" not in d for d in data):
        raise ValueError("réponse Open-Meteo inattendue")
    return {"points": [{**p, "grid_elevation": d.get("elevation"), "daily": {k: d["daily"].get(k) for k in ("time", *DAILY)}}
                       for p, d in zip(pts, data)]}


def forecast(fetch: bool = True) -> tuple[dict | None, str]:
    """Daily forecast of the regional points for the next 16 days (cached for the day of issue)."""
    from . import extsrc
    if not cfg()["weather_enabled"]:
        return None, "désactivée"
    return extsrc.cached("forecast", [cfg()["forecast_url"], cfg()["weather_points"], DAILY, date.today().isoformat()],
                         _fetch_forecast, fetch)


def forecast_day(point: dict, t: datetime) -> dict | None:
    days = point["daily"]["time"]
    if t.date().isoformat() not in days:
        return None
    i = days.index(t.date().isoformat())
    return {k: point["daily"][k][i] for k in DAILY}


def nearest_point(data: dict, lat: float, lon: float) -> dict:
    def d(p):
        return math.hypot(p["lat"] - lat, (p["lon"] - lon) * math.cos(math.radians(lat)))
    return min(data["points"], key=d)


def window_stats(point: dict, t: datetime) -> dict:
    """Normals of the calendar window around t (± window_days, every cached year) and, if t is a cached day,
    the value observed that day."""
    c = cfg()
    days = point["daily"]["time"]
    idx = {d: i for i, d in enumerate(days)}
    y0, y1 = int(days[0][:4]), int(days[-1][:4])
    window = []
    for y in range(y0, y1 + 1):
        try:
            centre = t.date().replace(year=y)
        except ValueError:                                # 29 February
            centre = date(y, 2, 28)
        for k in range(-c["window_days"], c["window_days"] + 1):
            i = idx.get((centre + timedelta(days=k)).isoformat())
            if i is not None:
                window.append(i)

    def vals(key):
        return [point["daily"][key][i] for i in window if point["daily"][key][i] is not None]

    gust, snow, tmin = vals("wind_gusts_10m_max"), vals("snowfall_sum"), vals("temperature_2m_min")
    n = len(gust) or 1
    obs_i = idx.get(t.date().isoformat())
    observed = None if obs_i is None else {k: point["daily"][k][obs_i] for k in DAILY}
    return {
        "days": len(window), "years": [y0, y1],
        "gust_max_kmh": max(gust) if gust else None,
        "gust_days": sum(1 for g in gust if g >= c["gust_kmh"]), "gust_freq": round(sum(1 for g in gust if g >= c["gust_kmh"]) / n, 2),
        "snow_days": sum(1 for s in snow if s >= c["snow_cm"]), "snow_freq": round(sum(1 for s in snow if s >= c["snow_cm"]) / (len(snow) or 1), 2),
        "frost_days": sum(1 for x in tmin if x <= c["frost_c"]), "frost_freq": round(sum(1 for x in tmin if x <= c["frost_c"]) / (len(tmin) or 1), 2),
        "observed": observed,
    }
