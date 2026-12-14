"""Attach REAL line routes from EDF open data (GeoJSON) to our lines.

EDF SEI publishes "Lignes haute tension (HTB aérien / souterrain) - Corse" on data.gouv.fr.
The old download URLs (opendata-corse-outremer.edf.fr) now redirect to opendata.edf.fr:
download the GeoJSON by hand (or ask the coaches) into data/opendata/, then run:

    python backend/scripts/import_opendata.py data/opendata/htb_aerien.geojson [more.geojson ...]

Each feature's two ends are snapped to the nearest substation (< 4 km). If a line of ours links
those two substations, its geometry is replaced by the real route. Unmatched features are listed
so we can add missing substations to data/network/*.json.
NOTE: not yet tested on the real file (its exact properties are unknown) - adjust if needed.
"""
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.db import connect  # noqa: E402

SNAP_KM = 4.0


def dist_km(a, b):
    dlat = (a[0] - b[0]) * 111.0
    dlon = (a[1] - b[1]) * 111.0 * math.cos(math.radians(a[0]))
    return math.hypot(dlat, dlon)


def coords_of(geom):
    if geom["type"] == "LineString":
        return [geom["coordinates"]]
    if geom["type"] == "MultiLineString":
        return geom["coordinates"]
    return []


def main(paths):
    conn = connect()
    subs = [dict(r) for r in conn.execute("SELECT id, name, lat, lon FROM substations")]
    lines = [dict(r) for r in conn.execute("SELECT id, from_id, to_id FROM lines")]
    pair_to_line = {frozenset((l["from_id"], l["to_id"])): l["id"] for l in lines}

    def nearest(pt):
        best = min(subs, key=lambda s: dist_km(pt, (s["lat"], s["lon"])))
        return best if dist_km(pt, (best["lat"], best["lon"])) <= SNAP_KM else None

    matched, unmatched = 0, []
    for p in paths:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        for f in data.get("features", []):
            for part in coords_of(f.get("geometry") or {}):
                latlon = [[c[1], c[0]] for c in part]  # GeoJSON is [lon, lat]
                if len(latlon) < 2:
                    continue
                a, b = nearest(latlon[0]), nearest(latlon[-1])
                lid = pair_to_line.get(frozenset((a["id"], b["id"]))) if a and b else None
                if lid:
                    conn.execute("UPDATE lines SET geometry=? WHERE id=?", (json.dumps(latlon), lid))
                    matched += 1
                else:
                    unmatched.append((f.get("properties", {}), latlon[0], latlon[-1]))
    conn.commit()
    print(f"{matched} tracés rattachés, {len(unmatched)} non rattachés")
    for props, s, e in unmatched[:30]:
        print("  ?", json.dumps(props, ensure_ascii=False)[:120], "de", s, "à", e)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(sys.argv[1:])
