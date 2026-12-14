"""Independent terrain altitude from the Copernicus DEM GLO-90 (90 m), served by the Open-Meteo elevation API
(no key). Independent of the Terrarium tiles used by the 3D view in the browser.

Privacy: the API takes coordinates, so we never send a poste position. For each ~5 km tile containing a poste
(`terrain_tile_deg`), we ask the altitude of a regular grid of points (`terrain_step_deg`) covering the whole
tile, and pick the grid point nearest to the poste locally. The answer for a poste is therefore the altitude
of a point at most half a grid step away (stated with the value), plus the altitude range of the neighbouring
grid points (relief around the site). Terrain does not change: cached on disk for good.
"""
import math

from . import extsrc

SOURCE_NAME = "Copernicus DEM GLO-90 (via l'API Elevation d'Open-Meteo)"
SOURCE_URL = "https://open-meteo.com/en/docs/elevation-api"
LICENCE = "Copernicus DEM © DLR / Airbus, licence Copernicus ; API Open-Meteo CC BY 4.0"
MAX_POINTS = 100                       # per request (API limit)


def cfg() -> dict:
    return extsrc.cfg()


def _grid(lat0: float, lon0: float) -> list[tuple[float, float]]:
    deg, step = cfg()["terrain_tile_deg"], cfg()["terrain_step_deg"]
    n = round(deg / step)
    return [(round(lat0 + (i + 0.5) * step, 5), round(lon0 + (j + 0.5) * step, 5)) for i in range(n) for j in range(n)]


def _fetch_tile(lat0: float, lon0: float) -> dict:
    pts = _grid(lat0, lon0)
    elev = []
    with extsrc.client() as c:
        for k in range(0, len(pts), MAX_POINTS):
            chunk = pts[k:k + MAX_POINTS]
            r = c.get(cfg()["terrain_url"], params={"latitude": ",".join(f"{a}" for a, _ in chunk),
                                                    "longitude": ",".join(f"{b}" for _, b in chunk)})
            r.raise_for_status()
            e = r.json()["elevation"]
            if len(e) != len(chunk):
                raise ValueError("réponse Elevation inattendue")
            elev += e
    return {"tile": [lat0, lon0], "points": [[a, b, z] for (a, b), z in zip(pts, elev)]}


def altitudes(points: list[dict], fetch: bool = True) -> dict:
    """{"status", "retrieved_at", "values": {id: {altitude_m, offset_m, range_m: [min, max], tile}}}."""
    out = {"source": SOURCE_NAME, "url": SOURCE_URL, "licence": LICENCE, "nature": "modèle numérique de terrain (mesure satellite radar)",
           "resolution": f"90 m ; point de grille le plus proche (pas de {cfg()['terrain_step_deg']}°)", "values": {}, "status": "non utilisée"}
    if not cfg()["terrain_enabled"]:
        out["status"] = "désactivée"
        return out
    if not points:
        return out
    deg = cfg()["terrain_tile_deg"]
    tiles: dict = {}
    for p in points:
        tiles.setdefault(extsrc.tile_of(p["lat"], p["lon"], deg), []).append(p)
    statuses, times = [], []
    step = cfg()["terrain_step_deg"]
    for (lat0, lon0), pts in tiles.items():
        data, st = extsrc.cached("terrain", [cfg()["terrain_url"], lat0, lon0, deg, step],
                                 lambda: _fetch_tile(lat0, lon0), fetch)
        statuses.append(st)
        if not data:
            continue
        times.append(data["retrieved_at"])
        grid = data["points"]
        for p in pts:
            kx = 111200 * math.cos(math.radians(p["lat"]))
            dist = lambda g: math.hypot((g[0] - p["lat"]) * 111200, (g[1] - p["lon"]) * kx)
            best = min(grid, key=dist)
            near = [g[2] for g in grid if dist(g) <= step * 111200 * 1.5]
            out["values"][p["id"]] = {"altitude_m": round(best[2]), "offset_m": round(dist(best)),
                                      "range_m": [round(min(near)), round(max(near))], "tile": [lat0, lon0, deg]}
    out["status"] = extsrc.merge_status(statuses)
    if times:
        out["retrieved_at"] = min(times)
    return out
