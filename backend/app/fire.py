"""Wildfire danger context from Copernicus EFFIS (European Forest Fire Information System), no key.

EFFIS does not return values for a point (its GetFeatureInfo answers an empty template, tested), so we fetch
the public map of the Fire Weather Index (WMS layer `mf010.fwi`) for the bounding box of the island only, and
read the danger class of each pixel from the legend colours (6 classes, exact colours of the legend).
The class is read locally at the poste coordinates: no poste position leaves the server.

Availability (tested): about two past years up to ~3 days ahead. Outside this range the image is empty and
the date is reported as "no data", never filled. For a study date beyond the forecast, the same calendar day
of the past years that have data gives the usual danger of the period (climatology), stated as such.
A danger class around a poste is a regional indicator: it does not say that a given line is exposed
(the line routes are unknown).
"""
from datetime import date, timedelta

from . import extsrc

SOURCE_NAME = "Copernicus EFFIS, indice forêt-météo (FWI)"
SOURCE_URL = "https://forest-fire.emergency.copernicus.eu/apps/effis.statistics/"
WMS_DOC = "https://maps.effis.emergency.copernicus.eu/effis?SERVICE=WMS&REQUEST=GetCapabilities"
LICENCE = "Copernicus EMS / EFFIS, réutilisation libre avec mention de la source"
# Legend of the layer (GetLegendGraphic): colour -> (class, label, FWI range)
CLASSES = {
    (156, 255, 192): (1, "faible", "< 11,2"),
    (205, 226, 78): (2, "modéré", "11,2 – 21,3"),
    (230, 172, 0): (3, "élevé", "21,3 – 38"),
    (217, 112, 16): (4, "très élevé", "38 – 50"),
    (173, 6, 14): (5, "extrême", "50 – 70"),
    (58, 0, 21): (6, "très extrême", "> 70"),
}
LABELS = {c: (lab, rng) for c, lab, rng in CLASSES.values()}


def cfg() -> dict:
    return extsrc.cfg()


def _grid_size() -> tuple[list, int, int]:
    b = cfg()["fire_bbox"]                                 # [min_lon, min_lat, max_lon, max_lat]
    step = cfg()["fire_px_deg"]
    return b, round((b[2] - b[0]) / step), round((b[3] - b[1]) / step)


def _fetch_day(day: date) -> dict:
    b, w, h = _grid_size()
    params = {"SERVICE": "WMS", "VERSION": "1.1.1", "REQUEST": "GetMap", "LAYERS": cfg()["fire_layer"], "STYLES": "",
              "SRS": "EPSG:4326", "BBOX": ",".join(str(x) for x in b), "WIDTH": w, "HEIGHT": h,
              "FORMAT": "image/png", "TRANSPARENT": "true", "TIME": day.isoformat()}
    with extsrc.client() as c:
        r = c.get(cfg()["fire_url"], params=params)
    r.raise_for_status()
    if not r.headers.get("content-type", "").startswith("image/png"):
        raise ValueError("réponse EFFIS inattendue (pas une image)")
    return {"grid": classify(r.content), "bbox": b, "date": day.isoformat()}


def classify(png: bytes) -> list[str]:
    """Image -> rows of digits: '0' = no data (transparent or unknown colour), '1'..'6' = danger class."""
    _, _, rows = extsrc.png_rgba(png)
    return ["".join(str(CLASSES.get(p[:3], (0,))[0]) if p[3] else "0" for p in row) for row in rows]


def day_grid(day: date, fetch: bool = True) -> tuple[dict | None, str]:
    """Danger grid of a day. status "ok"/"cache", "sans donnée" (EFFIS has nothing for that date) or unavailable."""
    if not cfg()["fire_enabled"]:
        return None, "désactivée"
    # forecasts change during the day of issue: the key includes today's date for future days
    key = [cfg()["fire_url"], cfg()["fire_layer"], cfg()["fire_bbox"], cfg()["fire_px_deg"], day.isoformat(),
           date.today().isoformat() if day >= date.today() else "hist"]
    data, status = extsrc.cached("fire", key, lambda: _fetch_day(day), fetch)
    if data and not any(ch != "0" for row in data["grid"] for ch in row):
        return None, "sans donnée"
    return data, status


def value_at(data: dict, lat: float, lon: float) -> dict | None:
    """Danger class of the pixel holding the point, or of the nearest pixel with data within 3 px (coast)."""
    b = data["bbox"]
    h, w = len(data["grid"]), len(data["grid"][0])
    px = int((lon - b[0]) / (b[2] - b[0]) * w)
    py = int((b[3] - lat) / (b[3] - b[1]) * h)
    best = None
    for r in range(0, 4):
        for dy in range(-r, r + 1):
            for dx in range(-r, r + 1):
                x, y = px + dx, py + dy
                if 0 <= x < w and 0 <= y < h and data["grid"][y][x] != "0":
                    d = dx * dx + dy * dy
                    if best is None or d < best[0]:
                        best = (d, int(data["grid"][y][x]), dx, dy)
        if best:
            break
    if not best:
        return None
    _, cls, dx, dy = best
    step = (b[2] - b[0]) / w
    label, rng = LABELS[cls]
    return {"class": cls, "label": label, "fwi_range": rng, "shift_px": max(abs(dx), abs(dy)),
            "cell": {"lat": round(b[3] - (py + dy + 0.5) * step, 3), "lon": round(b[0] + (px + dx + 0.5) * step, 3), "size_deg": step}}


def context(day: date, points: list[dict], fetch: bool = True) -> dict:
    """Danger class at each point (postes of the study) for the study day, or the usual danger of that calendar
    day over the past years when the day itself has no data. Returns observations + status for the summary."""
    c = cfg()
    today = date.today()
    out = {"source": SOURCE_NAME, "url": SOURCE_URL, "wms": WMS_DOC, "licence": LICENCE, "mode": None, "status": "non utilisée",
           "days": [], "points": []}
    if not c["fire_enabled"]:
        out["status"] = "désactivée"
        return out
    statuses = []
    if (day - today).days <= c["fire_forecast_days"]:
        data, st = day_grid(day, fetch)
        statuses.append(st)
        if data:
            out["mode"] = "jour"
            out["nature"] = "prévision (modèle)" if day > today else "indice calculé (analyse météo)"
            out["retrieved_at"] = data["retrieved_at"]
            out["days"] = [day.isoformat()]
            for p in points:
                v = value_at(data, p["lat"], p["lon"])
                out["points"].append({"id": p["id"], "value": v})
            out["status"] = extsrc.merge_status(statuses)
            return out
    # usual danger of the period: same calendar day of the past years that have data
    years, past = [], []
    for y in range(today.year, today.year - c["fire_years"] - 1, -1):
        try:
            d = day.replace(year=y)
        except ValueError:                                   # 29 February
            d = date(y, 2, 28)
        if d < today:
            past.append(d)
    for d in past[:c["fire_years"]]:
        data, st = day_grid(d, fetch)
        statuses.append(st if st != "sans donnée" else "ok")
        if data:
            years.append((d, data))
    out["status"] = extsrc.merge_status(statuses)
    if not years:
        out["mode"] = "aucune"
        if out["status"] in ("ok", "cache"):
            out["status"] = "sans donnée pour ces dates"
        return out
    out["mode"] = "climatologie"
    out["nature"] = "indice calculé les années passées (même jour calendaire)"
    out["retrieved_at"] = min(d["retrieved_at"] for _, d in years)
    out["days"] = [d.isoformat() for d, _ in years]
    for p in points:
        vals = [value_at(g, p["lat"], p["lon"]) for _, g in years]
        vals = [v for v in vals if v]
        out["points"].append({"id": p["id"], "values": vals,
                              "high_years": sum(1 for v in vals if v["class"] >= c["fire_high_class"]), "years": len(vals)})
    return out


def horizon_day() -> date:
    return date.today() + timedelta(days=cfg()["fire_forecast_days"])
