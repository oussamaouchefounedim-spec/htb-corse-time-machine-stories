"""Import EDF's anonymised reference workbook into the application databases.

    python backend/scripts/import_reference.py [path/to/reseau_et_contraintes_reference.xlsx]

Default path: config data.reference_file (data/private/…, ignored by Git: the workbook is EDF's).
seed.py calls this script automatically when that file is present (config data.dataset = "auto").

Sheets used (see docs/DONNEES.md):
  postes                     name, Latitude, Longitude                     -> substations
  lignes                     name "PosteA-PosteB[_A|_B]"                   -> lines (both ends from the name,
                                                                              _A/_B = two distinct circuits)
  lignes_dispo_histo         hourly 1/0 per line, 2025 (wide format)       -> past outages (source historique)
  lignes_dispo_prev          hourly 1/0 per line, 2027                     -> coherence check of the events
  evenements_prev            name, outage_begin, outage_end, duration_h    -> planned works (source previsionnel);
                                                                              outage_end is the LAST unavailable hour
                                                                              (08:00 -> 17:00 = 106 h), so end = outage_end + 1 h
  lignes_puissance_histo     hourly MW per line, 2025                      -> transits database
  contraintes_texte          line, constraint number, texte                -> line_constraints
  contrainte_postes_antenne  weekly evening peak per poste + backup limits -> substation_load_weekly, backup_*_mw

Bouclages (lines open in normal operation, closed on decision when production is high) are not in the
workbook: the team's own list in config reference.bouclages is added as lines with normally_open = 1.

A substation name that is not an anonymised code (PosteNN) is replaced by PosteX1, PosteX2… in every sheet,
texts included, so no real name reaches the databases or the console. A poste missing from the postes sheet
(no coordinates) gets config reference.positions, else is placed next to a neighbour ("position approximative").

The workbook does not say which postes are power sources: they are listed in config reference.sources.
Line capacities are not given either: capacity = max measured flow x capacity_factor (config), at least
min_capacity_mw. Both are assumptions to validate with EDF (docs/LIMITES.md).
"""
import json
import math
import re
import sqlite3
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import path_setting, settings  # noqa: E402
from app.db import DB_PATH, connect, reset_db  # noqa: E402
from app.timeutil import fmt, parse_ts  # noqa: E402

HOUR = timedelta(hours=1)
ANONYMISED = re.compile(r"^Poste\d+$")


# ---------------------------------------------------------------- reading
def read_workbook(path: Path) -> dict:
    from openpyxl import load_workbook
    wb = load_workbook(path, read_only=True, data_only=True)
    return {ws.title: [list(r) for r in ws.iter_rows(values_only=True)] for ws in wb.worksheets}


def anonymise(wb: dict) -> list:
    """Replace every substation name that is not an anonymised code (PosteNN) by PosteX1, PosteX2… in all the
    cells of all the sheets (line names, headers, texts). Returns the codes used, never the original names."""
    names = []
    for r in wb["lignes"][1:]:
        if r and r[0]:
            names += [n for n in split_line_name(str(r[0]))[:2] if not ANONYMISED.match(n) and n not in names]
    names += [str(r[0]) for r in wb["postes"][1:] if r and r[0] and not ANONYMISED.match(str(r[0]))
              and str(r[0]) not in names]
    if not names:
        return []
    codes = {n.lower(): f"PosteX{i}" for i, n in enumerate(names, 1)}
    # whole name only (not inside a longer word), whatever the case
    pattern = re.compile(r"(?<![A-Za-z0-9])(" + "|".join(re.escape(n) for n in names) + r")(?![A-Za-z0-9])", re.I)
    for rows in wb.values():
        for r in rows:
            for j, v in enumerate(r):
                if isinstance(v, str) and pattern.search(v):
                    r[j] = pattern.sub(lambda m: codes[m[1].lower()], v)
    return list(codes.values())


def place_missing(postes: dict, line_names: list, positions: dict) -> list:
    """Coordinates for line ends absent from the postes sheet: config reference.positions, else next to a
    neighbour that has coordinates. Adds them to postes; returns those placed approximately."""
    approx = []
    for name in line_names:
        a, b, _ = split_line_name(name)
        for n, other in ((a, b), (b, a)):
            if n in postes:
                continue
            if n in positions:
                postes[n] = tuple(float(x) for x in positions[n])
            elif other in postes:
                postes[n] = (postes[other][0], postes[other][1] - 0.05)
                approx.append(n)
    return approx


def _ts(v) -> datetime:
    return v if isinstance(v, datetime) else parse_ts(str(v))


def split_line_name(name: str) -> tuple[str, str, str | None]:
    """'Poste11-Poste21_A' -> ('Poste11', 'Poste21', 'A')."""
    base, _, circuit = name.partition("_")
    a, sep, b = base.partition("-")
    if not sep or not a or not b:
        raise ValueError(f"nom de ligne illisible : {name!r} (attendu PosteA-PosteB)")
    return a, b, circuit or None


def wide_to_series(rows: list) -> tuple[list, dict]:
    """Wide hourly sheet (timestamp + one column per line) -> (timestamps, {line: [values]})."""
    header = rows[0]
    data = [r for r in rows[1:] if r and r[0] is not None]
    times = [_ts(r[0]) for r in data]
    return times, {name: [r[i] for r in data] for i, name in enumerate(header) if i and name}


def outage_runs(times: list, values: list) -> list:
    """Consecutive hours at 0 -> [(start, end)], end = last unavailable hour + 1 h."""
    runs, start = [], None
    for t, v in zip(times, values):
        if v == 0 and start is None:
            start = t
        elif v != 0 and start is not None:
            runs.append((start, t))
            start = None
    if start is not None:
        runs.append((start, times[-1] + HOUR))
    return runs


def read_antenna(rows: list) -> tuple[dict, dict, dict]:
    """contrainte_postes_antenne -> ({poste: {week: mw}}, {poste: backup winter}, {poste: backup summer}).
    The poste names are on the 4th row, not in the Excel header (see the EDF notice)."""
    names_row = next(i for i, r in enumerate(rows) if r and r[0] is None and any(str(c or "").startswith("Poste") for c in r))
    names = rows[names_row]
    cols = {i: n for i, n in enumerate(names) if i and n}
    winter = next(r for r in rows[:names_row] if "hiver" in str(r[0]).lower())
    summer = next(r for r in rows[:names_row] if "hiver" not in str(r[0]).lower()
                  and any(w in str(r[0]).lower() for w in ("été", "ete")))
    weekly: dict = {}
    for r in rows[names_row + 1:]:
        if not r or not isinstance(r[0], (int, float)):
            continue
        for i, n in cols.items():
            if isinstance(r[i], (int, float)):
                weekly.setdefault(n, {})[int(r[0])] = float(r[i])
    return (weekly, {n: float(winter[i]) for i, n in cols.items() if isinstance(winter[i], (int, float))},
            {n: float(summer[i]) for i, n in cols.items() if isinstance(summer[i], (int, float))})


# ---------------------------------------------------------------- geometry
def _km(a, b) -> float:
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(h))


def _offset(a, b, d: float):
    """Segment a-b shifted sideways by d degrees (to draw two circuits side by side)."""
    dy, dx = b[0] - a[0], (b[1] - a[1]) * math.cos(math.radians(a[0]))
    n = math.hypot(dx, dy) or 1
    oy, ox = dx / n * d, -dy / n * d / math.cos(math.radians(a[0]))
    return [[a[0] + oy, a[1] + ox], [b[0] + oy, b[1] + ox]]


def add_bouclages(conn, items: list, postes: dict, default_mw: float, warnings: list) -> int:
    """Lines open in normal operation, from config reference.bouclages:
    [{"from": "Poste12", "to": "Poste28", "close_above_mw": 450, "capacity_mw": 60}] (the last two optional)."""
    rows = []
    for i, b in enumerate(items, 1):
        a, z = b.get("from"), b.get("to")
        if a not in postes or z not in postes or a == z:
            warnings.append(f"Bouclage n°{i} de la configuration ignoré : extrémités inconnues ou identiques")
            continue
        rows.append((f"BCL-{a}-{z}", f"{a} – {z} (bouclage)", a, z, 90, "aerien",
                     round(_km(postes[a], postes[z]) * 1.15, 1), b.get("capacity_mw") or default_mw,
                     1, b.get("close_above_mw")))
    conn.executemany("INSERT OR IGNORE INTO lines (id, name, from_id, to_id, voltage_kv, tech, length_km, capacity_mw, "
                     "normally_open, close_above_mw) VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
    return len(rows)


# ---------------------------------------------------------------- import
def main(path: Path | None = None) -> dict:
    cfg, ref = settings(), settings()["reference"]
    path = Path(path) if path else path_setting("data", "reference_file")
    if not path.exists():
        raise SystemExit(f"Classeur introuvable : {path}\nPlacez le fichier EDF à cet endroit ou passez son chemin en argument.")
    wb = read_workbook(path)
    warnings: list = []
    renamed = anonymise(wb)
    if renamed:
        warnings.append(f"{len(renamed)} nom(s) de poste non anonymisé(s) remplacé(s) par : {', '.join(renamed)}")

    postes = {r[0]: (float(r[1]), float(r[2])) for r in wb["postes"][1:] if r and r[0]}
    line_names = [r[0] for r in wb["lignes"][1:] if r and r[0]]
    approx = place_missing(postes, line_names, ref.get("positions") or {})
    for n in approx:
        warnings.append(f"{n} : absent de la feuille « postes », placé à côté de son voisin "
                        "(position approximative, à corriger dans la configuration reference.positions)")
    p_times, p_series = wide_to_series(wb["lignes_puissance_histo"])
    weekly, backup_w, backup_s = read_antenna(wb["contrainte_postes_antenne"])
    sources = ref.get("sources", {})

    conn = connect()
    reset_db(conn)

    # substations
    sub_rows = []
    for pid, (lat, lon) in postes.items():
        src = sources.get(pid, {})
        peak = max(weekly.get(pid, {0: 0}).values())
        name = pid + (" (position approximative)" if pid in approx else "")
        sub_rows.append((pid, name, lat, lon, 90, src.get("kind", "poste"),
                         src.get("source_mw", ref["default_source_mw"]) if src else 0,
                         round(peak, 1), "[]", backup_w.get(pid), backup_s.get(pid)))
    conn.executemany("INSERT INTO substations (id, name, lat, lon, voltage_kv, kind, source_mw, load_mw, transformers, "
                     "backup_winter_mw, backup_summer_mw) VALUES (?,?,?,?,?,?,?,?,?,?,?)", sub_rows)
    for pid in set(sources) - set(postes):
        warnings.append(f"Source déclarée dans la configuration mais absente du classeur : {pid}")

    # lines
    line_rows = []
    for name in line_names:
        a, b, circuit = split_line_name(name)
        if a not in postes or b not in postes:
            # do not echo the unknown name: it may be a real name the anonymisation missed
            warnings.append(f"Ligne n°{line_names.index(name) + 1} de la feuille « lignes » ignorée : "
                            "une extrémité n'est pas dans la feuille « postes »")
            continue
        flows = [abs(v) for v in p_series.get(name, []) if isinstance(v, (int, float))]
        cap = max(ref["min_capacity_mw"], math.ceil(max(flows, default=0) * ref["capacity_factor"]))
        geom = None
        if circuit:
            d = ref["parallel_offset_deg"] * (-1 if circuit == "A" else 1)
            geom = json.dumps(_offset(postes[a], postes[b], d))
        label = f"{a} – {b}" + (f" (circuit {circuit})" if circuit else "")
        line_rows.append((name, label, a, b, 90, "aerien", round(_km(postes[a], postes[b]) * 1.15, 1), cap, geom))
    conn.executemany("INSERT INTO lines (id, name, from_id, to_id, voltage_kv, tech, length_km, capacity_mw, geometry) "
                     "VALUES (?,?,?,?,?,?,?,?,?)", line_rows)
    known = {r[0] for r in line_rows}
    bouclages = add_bouclages(conn, ref.get("bouclages") or [], postes, ref["min_capacity_mw"], warnings)

    # past outages: runs of 0 in the hourly availability of 2025
    h_times, h_series = wide_to_series(wb["lignes_dispo_histo"])
    hist = [(name, fmt(s), fmt(e)) for name, vals in h_series.items() if name in known for s, e in outage_runs(h_times, vals)]
    conn.executemany("INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime) "
                     "VALUES (?,?,?,'consignee','Ligne indisponible (historique)','historique','continu')", hist)

    # planned works: events, checked against the hourly forecast availability
    f_times, f_series = wide_to_series(wb["lignes_dispo_prev"])
    t0 = f_times[0] if f_times else None
    covered: dict = {}
    events = []
    for i, r in enumerate([r for r in wb["evenements_prev"][1:] if r and r[0]], 1):
        name, begin, end, dur = r[0], _ts(r[1]), _ts(r[2]) + HOUR, r[3]
        if name not in known:
            warnings.append(f"Événement {i} ignoré : ligne absente du référentiel")
            continue
        if end <= begin:
            warnings.append(f"Événement {i} ({name}) : fin avant début")
            continue
        hours = int((end - begin) / HOUR)
        if dur is not None and abs(hours - float(dur)) > 1:
            warnings.append(f"Événement {i} ({name}) : durée annoncée {dur} h, dates = {hours} h")
        ref_id = f"EV27-{i:03d}"
        events.append((name, fmt(begin), fmt(end), ref_id))
        if t0 and name in f_series:
            idx = [int((begin - t0) / HOUR) + k for k in range(hours)]
            vals = f_series[name]
            covered.setdefault(name, set()).update(idx)
            ok = sum(1 for j in idx if 0 <= j < len(vals) and vals[j] == 0)
            if ok < hours:
                warnings.append(f"{ref_id} ({name}) : {hours - ok} h marquées disponibles dans lignes_dispo_prev")
    for name, vals in f_series.items():
        if name not in known:
            continue
        extra = sum(1 for j, v in enumerate(vals) if v == 0 and j not in covered.get(name, set()))
        if extra:
            warnings.append(f"{name} : {extra} h indisponibles dans lignes_dispo_prev sans événement correspondant")
    cur = conn.execute("INSERT INTO import_batches (filename, imported_at, rows_ok, rows_error, report) VALUES (?,?,?,?,?)",
                       (path.name, fmt(datetime.now()), len(events), 0, json.dumps({"warnings": warnings}, ensure_ascii=False)))
    conn.executemany("INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime, work_ref, batch_id) "
                     "VALUES (?,?,?,'consignee','Indisponibilité programmée (programme de travaux)','previsionnel','continu',?,?)",
                     [e + (cur.lastrowid,) for e in events])

    # texts, weekly loads, dataset label
    texts = [(r[0], int(r[1]), str(r[2])) for r in wb["contraintes_texte"][1:] if r and r[0] in known and r[2]]
    conn.executemany("INSERT OR REPLACE INTO line_constraints VALUES (?,?,?)", texts)
    conn.executemany("INSERT INTO substation_load_weekly VALUES (?,?,?)",
                     [(p, w, mw) for p, weeks in weekly.items() if p in postes for w, mw in weeks.items()])
    conn.execute("INSERT INTO dataset_info VALUES ('label', ?)", (ref["label"],))
    # date the app opens on: "today" is usually outside the workbook (history 2025, works 2027),
    # so open 2 hours into the first planned work, and compare with the same day of the history year
    # shortcuts of the Comparer view (before / after), computed from the workbook's dates
    presets = []
    if events:
        first = min(parse_ts(e[1]) for e in events) + 2 * HOUR
        conn.execute("INSERT INTO dataset_info VALUES ('default_at', ?)", (fmt(first),))
        if h_times:
            past = fmt(first.replace(year=h_times[0].year))
            conn.execute("INSERT INTO dataset_info VALUES ('compare_at', ?)", (past,))
            presets.append({"label": "Passé ↔ futur (même jour calendaire)", "a": past, "b": fmt(first)})
        presets.append({"label": "Veille ↔ premier jour de travaux", "a": fmt(first - timedelta(days=1)), "b": fmt(first)})
    if h_times:
        y = h_times[0].year
        presets.append({"label": f"Pointe d'hiver ↔ été {y} (historique)", "a": f"{y}-01-15T19:00", "b": f"{y}-07-15T19:00"})
    conn.execute("INSERT INTO dataset_info VALUES ('compare_presets', ?)", (json.dumps(presets, ensure_ascii=False),))
    conn.commit()

    # measured transits -> separate database
    tpath = path_setting("data", "transits_db")
    tconn = sqlite3.connect(tpath)
    tconn.executescript("DROP TABLE IF EXISTS transits; CREATE TABLE transits (line_id TEXT NOT NULL, ts TEXT NOT NULL, "
                        "mw REAL NOT NULL, PRIMARY KEY (line_id, ts));")
    trows = [(name, t.strftime("%Y-%m-%dT%H:00"), round(float(v), 2))
             for name, vals in p_series.items() if name in known
             for t, v in zip(p_times, vals) if isinstance(v, (int, float))]
    tconn.executemany("INSERT OR REPLACE INTO transits VALUES (?,?,?)", trows)
    tconn.commit()
    tconn.close()

    report = {"postes": len(sub_rows), "lignes": len(line_rows), "bouclages": bouclages, "historique": len(hist),
              "previsionnel": len(events), "contraintes_texte": len(texts), "transits": len(trows), "warnings": warnings}
    print(f"DB: {DB_PATH} (jeu de référence : {path.name})")
    print(f"  {report['postes']} postes, {report['lignes']} lignes, {report['historique']} indisponibilités passées, "
          f"{report['previsionnel']} travaux prévus, {report['contraintes_texte']} textes de contraintes")
    print(f"  {bouclages} bouclage(s) normalement ouvert(s) (hypothèse équipe, config reference.bouclages)")
    print(f"  base des transits ({tpath.name}) : {report['transits']} mesures horaires")
    print(f"  {len(warnings)} avertissement(s) de cohérence" + "".join(f"\n    - {w}" for w in warnings[:15]))
    return report


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else None)
