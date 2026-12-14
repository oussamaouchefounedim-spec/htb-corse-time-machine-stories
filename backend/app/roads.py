"""Mapped road access to the postes, from OpenStreetMap (Overpass API, no key).

Privacy: for each ~5 km tile containing a poste we download the roads of the whole tile (bounding box only) and
compute locally the distance from the poste to the nearest mapped road of each class. Cached on disk.
OSM is collaborative: a private access road may be missing, a track may be impassable. The distance says what
is mapped, not what is drivable, and assumes the poste coordinates of the dataset are exact.
"""
import math

from . import extsrc

SOURCE_NAME = "OpenStreetMap (API Overpass)"
SOURCE_URL = "https://wiki.openstreetmap.org/wiki/Overpass_API"
LICENCE = "© contributeurs OpenStreetMap, ODbL"
# classes we can drive a maintenance vehicle on (normally) vs tracks
ROADS = ("motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "service")
TRACKS = ("track",)


def cfg() -> dict:
    return extsrc.cfg()


def _fetch_tile(lat0: float, lon0: float) -> dict:
    deg = cfg()["roads_tile_deg"]
    bbox = f"{lat0},{lon0},{lat0 + deg},{lon0 + deg}"
    q = (f'[out:json][timeout:60];way["highway"~"^({"|".join(ROADS + TRACKS)})$"]({bbox});out tags geom;')
    d = extsrc.request("POST", cfg()["roads_url"], data={"data": q}).json()
    if "elements" not in d:
        raise ValueError(str(d.get("error") or d.get("remark") or "réponse Overpass inattendue")[:80])
    ways = [{"hw": e["tags"].get("highway"), "g": [[round(p["lat"], 6), round(p["lon"], 6)] for p in e.get("geometry", [])]}
            for e in d["elements"] if e.get("type") == "way"]
    return {"tile": [lat0, lon0, deg], "osm_base": d.get("osm3s", {}).get("timestamp_osm_base"), "ways": ways}


def _seg_dist(p, a, b, kx) -> float:
    """Distance in metres from point p to segment ab (local flat approximation)."""
    ax, ay = (a[1] - p[1]) * kx, (a[0] - p[0]) * 111200
    bx, by = (b[1] - p[1]) * kx, (b[0] - p[0]) * 111200
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L))
    return math.hypot(ax + t * dx, ay + t * dy)


def nearest(ways: list, lat: float, lon: float) -> dict:
    kx = 111200 * math.cos(math.radians(lat))
    best = {"road": None, "track": None}
    for w in ways:
        kind = "road" if w["hw"] in ROADS else "track"
        g = w["g"]
        for a, b in zip(g, g[1:]):
            d = _seg_dist((lat, lon), a, b, kx)
            if best[kind] is None or d < best[kind][0]:
                best[kind] = (d, w["hw"])
    return {k: ({"distance_m": round(v[0]), "highway": v[1]} if v else None) for k, v in best.items()}


def access(points: list[dict], fetch: bool = True) -> dict:
    out = {"source": SOURCE_NAME, "url": SOURCE_URL, "licence": LICENCE, "nature": "cartographie collaborative",
           "values": {}, "status": "non utilisée"}
    if not cfg()["roads_enabled"]:
        out["status"] = "désactivée"
        return out
    if not points:
        return out
    deg = cfg()["roads_tile_deg"]
    tiles: dict = {}
    for p in points:
        tiles.setdefault(extsrc.tile_of(p["lat"], p["lon"], deg), []).append(p)
    statuses, times, bases = [], [], []
    for (lat0, lon0), pts in tiles.items():
        data, st = extsrc.cached("roads", [cfg()["roads_url"], lat0, lon0, deg, ROADS, TRACKS], lambda: _fetch_tile(lat0, lon0), fetch)
        statuses.append(st)
        if not data:
            continue
        times.append(data["retrieved_at"])
        if data.get("osm_base"):
            bases.append(data["osm_base"])
        for p in pts:
            near = nearest(data["ways"], p["lat"], p["lon"])
            # a road farther than the tile edge may exist in the next tile: say "beyond" rather than a wrong value
            edge = min(p["lat"] - lat0, lat0 + deg - p["lat"], p["lon"] - lon0, lon0 + deg - p["lon"]) * 111200 * \
                min(1, math.cos(math.radians(p["lat"])))
            for k in ("road", "track"):
                if near[k] and near[k]["distance_m"] > edge:
                    near[k]["beyond_tile"] = True
            out["values"][p["id"]] = {**near, "tile": [lat0, lon0, deg], "edge_m": round(edge)}
    out["status"] = extsrc.merge_status(statuses)
    if times:
        out["retrieved_at"] = min(times)
    if bases:
        out["osm_base"] = min(bases)
    return out
