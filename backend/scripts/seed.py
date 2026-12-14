"""(Re)build the SQLite database: topology + simulated history + sample works programme.

Usage (from repo root):  python backend/scripts/seed.py [--dataset demo|reference]
Two datasets:
- demo: our anonymised demo files (data/network, data/forecast) + a SYNTHETIC history (fixed seed);
- reference: EDF's anonymised reference workbook (not versioned), imported by import_reference.py.
"""
import json
import math
import random
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import path_setting, settings  # noqa: E402
from app.db import DB_PATH, connect, reset_db  # noqa: E402
from build_transits_db import build_transits_db  # noqa: E402
from app.importer import import_forecast  # noqa: E402
from app.timeutil import fmt, now as now_fn, parse_ts  # noqa: E402

HISTORY_START = parse_ts(settings()["data"]["history_start"])
MAINT_CAUSES = ["Maintenance préventive", "Élagage sous la ligne", "Remplacement d'isolateurs",
                "Peinture des pylônes", "Contrôle thermographique", "Remplacement câble de garde"]
UNDERGROUND_CAUSES = ["Essais diélectriques câble", "Maintenance des jonctions", "Contrôle des extrémités"]
FAULT_WINTER = ["Déclenchement – coup de vent", "Déclenchement – foudre", "Défaut – neige collante"]
FAULT_SUMMER = ["Mise hors tension préventive – incendie de forêt", "Déclenchement – foudre (orage)",
                "Défaut – contact végétation"]
FAULT_OTHER = ["Défaut – avifaune", "Défaut – isolateur", "Déclenchement – cause indéterminée"]


def haversine_km(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(h))


def line_length(line, subs):
    pts = line.get("geometry") or [[subs[line["from_id"]]["lat"], subs[line["from_id"]]["lon"]],
                                    [subs[line["to_id"]]["lat"], subs[line["to_id"]]["lon"]]]
    return round(sum(haversine_km(p, q) for p, q in zip(pts, pts[1:])) * 1.15, 1)  # 1.15: routes are not straight


def generate_history(lines, end: datetime, rng: random.Random):
    events = []
    for line in lines:
        start = max(HISTORY_START, parse_ts(line["commissioned_at"])) if line.get("commissioned_at") else HISTORY_START
        if start >= end:
            continue
        aerial = line["tech"] == "aerien"
        for year in range(start.year, end.year + 1):
            # planned maintenance, mostly spring -> autumn, weekdays
            for _ in range(rng.choice([1, 2, 2, 3])):
                d = datetime(year, rng.randint(3, 10), rng.randint(1, 28), 8, 0)
                while d.weekday() >= 5:
                    d += timedelta(days=1)
                days = rng.randint(1, 5)
                regime = rng.choice(["journalier", "journalier", "continu"])
                if regime == "journalier":
                    s, e = d, (d + timedelta(days=days - 1)).replace(hour=17)
                else:
                    s = d.replace(hour=rng.choice([6, 7, 8]))
                    e = s + timedelta(days=days, hours=rng.randint(0, 8))
                if s < start or e > end:
                    continue
                cause = rng.choice(MAINT_CAUSES if aerial else UNDERGROUND_CAUSES)
                events.append((line["id"], s, e, "consignee", cause, regime))
            # faults: storms in winter, fires/thunderstorms in summer
            n_faults = rng.choices([0, 1, 2, 3], [0.35, 0.35, 0.2, 0.1])[0] if aerial else rng.choices([0, 1], [0.85, 0.15])[0]
            for _ in range(n_faults):
                month = rng.choices(range(1, 13), [3, 3, 2, 1, 1, 1, 3, 3, 2, 2, 3, 3])[0]
                s = datetime(year, month, rng.randint(1, 28), rng.randint(0, 23), rng.choice([0, 15, 30, 45]))
                e = s + timedelta(minutes=rng.choice([15, 30, 45, 90, 180, 360, 720]))
                if s < start or e > end:
                    continue
                pool = FAULT_WINTER if month in (11, 12, 1, 2, 3) else FAULT_SUMMER if month in (6, 7, 8, 9) else FAULT_OTHER
                events.append((line["id"], s, e, "defaut", rng.choice(pool), "continu"))

    # Scripted demo scenarios (fictional, clearly labelled)
    storm = datetime(2025, 11, 23, 2, 10)
    for lid in ("L-P02-P03", "L-P05-P03"):
        events.append((lid, storm, storm + timedelta(hours=5, minutes=30), "defaut",
                       "Épisode de tempête (scénario de démonstration)", "continu"))
    fire = datetime(2024, 8, 6, 14, 0)
    events.append(("L-P07-H2", fire, fire + timedelta(hours=9), "defaut",
                   "Mise hors tension préventive – incendie de forêt (scénario de démonstration)", "continu"))
    # degraded state and annotations (in the recent past, so they show up "today")
    heat = end - timedelta(days=20)
    events.append(("L-T1-P05", heat.replace(hour=0, minute=0), end + timedelta(days=40), "degrade",
                   "Limitation de transit – tenue thermique d'un raccord à surveiller", "continu", None, 70))
    events.append(("L-P13-P14", end - timedelta(days=3), end + timedelta(days=12), "annotation",
                   "Inspection par drone programmée", "continu", "Inspection drone en cours – pas d'impact électrique", None))
    events = [e + (None, None) if len(e) == 6 else e for e in events]
    return [e for e in events if e[1] <= end]


# Shortcuts of the Comparer view, tied to the dates of the demo files (programme, lines.json, storm above).
DEMO_COMPARE_PRESETS = [
    ("Veille ↔ jour du conflit P07", "2027-04-19T10:00", "2027-04-20T10:00"),
    ("Été : avant / pendant rénovation IC-B", "2027-07-15T18:00", "2028-07-15T18:00"),
    ("Avant / après nouvelle ligne T3 – T2", "2027-01-15T19:00", "2029-01-15T19:00"),
    ("Passé ↔ futur : tempête du 23/11/2025 ↔ même jour 2027", "2025-11-23T04:00", "2027-11-23T04:00"),
]


def main(dataset: str | None = None):
    """dataset: "demo" (files of data/), "reference" (EDF workbook, see import_reference.py)
    or None = config data.dataset ("auto": the reference workbook if the file is present, else the demo)."""
    dataset = dataset or settings()["data"].get("dataset", "auto")
    ref = path_setting("data", "reference_file") if settings()["data"].get("reference_file") else None
    if dataset == "reference" or (dataset == "auto" and ref and ref.exists()):
        import import_reference
        return import_reference.main(ref)
    conn = connect()
    reset_db(conn)
    conn.execute("INSERT INTO dataset_info VALUES ('label', ?)", (settings()["app"]["demo_badge"],))
    conn.execute("INSERT INTO dataset_info VALUES ('compare_presets', ?)",
                 (json.dumps([{"label": l, "a": a, "b": b} for l, a, b in DEMO_COMPARE_PRESETS], ensure_ascii=False),))

    net = path_setting("data", "network_dir")
    subs = json.loads((net / "substations.json").read_text(encoding="utf-8"))
    lines = json.loads((net / "lines.json").read_text(encoding="utf-8"))
    subs_by_id = {s["id"]: s for s in subs}

    conn.executemany(
        "INSERT INTO substations (id, name, lat, lon, voltage_kv, kind, source_mw, source_from, source_until, "
        "commissioned_at, decommissioned_at, load_mw, transformers, backup_winter_mw, backup_summer_mw) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [(s["id"], s["name"], s["lat"], s["lon"], s.get("voltage_kv"), s["kind"], s.get("source_mw", 0),
          s.get("source_from"), s.get("source_until"), s.get("commissioned_at"), s.get("decommissioned_at"),
          s.get("load_mw", 0), json.dumps(s.get("transformers", []), ensure_ascii=False),
          s.get("backup_winter_mw"), s.get("backup_summer_mw"))
         for s in subs])
    conn.executemany(
        "INSERT INTO lines (id, name, from_id, to_id, voltage_kv, tech, length_km, capacity_mw, link_group, "
        "commissioned_at, decommissioned_at, geometry, normally_open, close_above_mw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [(l["id"], l["name"], l["from_id"], l["to_id"], l.get("voltage_kv"), l.get("tech"),
          l.get("length_km") or line_length(l, subs_by_id), l.get("capacity_mw"), l.get("link_group"),
          l.get("commissioned_at"), l.get("decommissioned_at"),
          json.dumps(l["geometry"]) if l.get("geometry") else None,
          int(bool(l.get("normally_open"))), l.get("close_above_mw")) for l in lines])

    history = generate_history(lines, now_fn(), random.Random(2026))
    conn.executemany(
        "INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime, note, limit_pct) "
        "VALUES (?,?,?,?,?,'historique',?,?,?)",
        [(lid, fmt(s), fmt(e), st, cause, regime, note, lim) for lid, s, e, st, cause, regime, note, lim in history])
    conn.commit()

    csv_path = path_setting("data", "forecast_file")
    report = import_forecast(conn, csv_path.name, csv_path.read_bytes())
    print(f"DB: {DB_PATH}")
    print(f"  {len(subs)} postes/sources, {len(lines)} lignes, {len(history)} événements historiques")
    print(f"  programme prévisionnel : {report['rows_ok']} travaux importés, {report['rows_error']} erreurs")
    n = build_transits_db(conn)
    print(f"  base des transits ({path_setting('data', 'transits_db').name}) : {n} mesures horaires")


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="(Re)build the databases.")
    ap.add_argument("--dataset", choices=["auto", "demo", "reference"], help="default: config data.dataset")
    main(ap.parse_args().dataset)
