"""Import of the planned-works export (CSV ; or , / XLSX).

The real EDF export format is unknown yet (question for the coaches), so columns are matched
through aliases and dates accept French and ISO formats. Bad rows are reported, not fatal.
"""
import csv
import io
import json
import re
import unicodedata
from datetime import datetime

from .timeutil import fmt, now as now_fn, parse_ts


def norm(s) -> str:
    s = unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode().lower().strip()
    s = s.replace("'", "").replace("’", "")
    return re.sub(r"[^a-z0-9]+", "_", s).strip("_")


ALIASES = {
    "line_id": ["ouvrage", "ligne", "line_id", "id_ligne", "code_ouvrage", "liaison", "troncon"],
    "start": ["date_debut", "debut", "start", "start_ts", "date_de_debut", "du"],
    "end": ["date_fin", "fin", "end", "end_ts", "date_de_fin", "au"],
    "status": ["nature", "type", "statut", "status", "etat"],
    "regime": ["regime", "mode", "regime_de_consignation"],
    "cause": ["description", "motif", "libelle", "commentaire", "cause", "objet"],
    "work_ref": ["id_travaux", "reference", "ref", "id", "numero", "n_gmao"],
    "limit_pct": ["limitation_pct", "limitation", "limite_pct", "capacite_pct", "limit_pct"],
    "note": ["annotation", "note", "remarque"],
}

# nature column -> status (first match wins)
NATURE_TO_STATUS = [("defaut", "defaut"), ("avarie", "defaut"), ("degrad", "degrade"), ("limit", "degrade"),
                    ("annotation", "annotation"), ("note", "annotation"), ("info", "annotation")]


def read_rows(filename: str, data: bytes) -> list:
    if filename.lower().endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        rows = list(wb.active.iter_rows(values_only=True))
        if not rows:
            return []
        header = [norm(h) if h is not None else "" for h in rows[0]]
        return [dict(zip(header, r)) for r in rows[1:] if any(v not in (None, "") for v in r)]

    text = None
    for enc in ("utf-8-sig", "cp1252"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise ValueError("Encodage du fichier non reconnu")
    sample = text[:4096]
    delim = ";" if sample.count(";") >= sample.count(",") else ","
    reader = csv.DictReader(io.StringIO(text), delimiter=delim)
    return [{norm(k): v for k, v in r.items() if k is not None}
            for r in reader if any(isinstance(v, str) and v.strip() for v in r.values())]


def _pick(row: dict, key: str):
    for alias in ALIASES[key]:
        v = row.get(alias)
        if v not in (None, ""):
            return v
    return None


def import_forecast(conn, filename: str, data: bytes, replace: bool = True) -> dict:
    rows = read_rows(filename, data)
    lines = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM lines")}
    by_id = {norm(i): i for i in lines}
    by_name = {norm(n): i for i, n in lines.items()}
    now = now_fn()

    errors, warnings, valid = [], [], []
    for i, row in enumerate(rows, start=2):  # row 1 = header
        raw = _pick(row, "line_id")
        if raw is None:
            errors.append({"row": i, "message": "Ouvrage manquant"})
            continue
        line_id = by_id.get(norm(raw)) or by_name.get(norm(raw))
        if not line_id:
            errors.append({"row": i, "message": f"Ouvrage inconnu : {raw}"})
            continue
        try:
            start, end = parse_ts(_pick(row, "start")), parse_ts(_pick(row, "end"))
        except ValueError as e:
            errors.append({"row": i, "message": str(e)})
            continue
        if end <= start:
            errors.append({"row": i, "message": "La date de fin précède la date de début"})
            continue
        regime = "journalier" if "jour" in norm(_pick(row, "regime") or "") else "continu"
        if regime == "journalier" and start.time() >= end.time():
            warnings.append({"row": i, "message": "Régime journalier sans plage horaire exploitable : traité en continu"})
        if end <= now:
            warnings.append({"row": i, "message": "Travaux entièrement dans le passé"})
        nature = norm(_pick(row, "status") or "")
        status = next((st for key, st in NATURE_TO_STATUS if key in nature), "consignee")
        limit = None
        if status == "degrade":
            try:
                limit = float(str(_pick(row, "limit_pct") or "").replace("%", "").replace(",", "."))
                if not 0 < limit <= 100:
                    raise ValueError
            except ValueError:
                errors.append({"row": i, "message": "État dégradé sans limitation_pct valide (1 à 100)"})
                continue
        note = _pick(row, "note")
        valid.append({
            "line_id": line_id, "start_ts": fmt(start), "end_ts": fmt(end), "status": status, "regime": regime,
            "cause": str(_pick(row, "cause") or "Travaux programmés"),
            "work_ref": str(_pick(row, "work_ref") or f"L{i}"),
            "limit_pct": limit, "note": str(note) if note else None,
        })

    by_line: dict = {}
    for v in valid:
        if v["status"] in ("consignee", "defaut"):
            by_line.setdefault(v["line_id"], []).append(v)
    for lid, items in by_line.items():
        items.sort(key=lambda v: v["start_ts"])
        for a, b in zip(items, items[1:]):
            if b["start_ts"] < a["end_ts"]:
                warnings.append({"row": None, "message": f"{a['work_ref']} et {b['work_ref']} se chevauchent sur {lines[lid]}"})

    report = {"filename": filename, "rows_total": len(rows), "rows_ok": len(valid),
              "rows_error": len(errors), "errors": errors, "warnings": warnings, "replaced": False}
    if not valid:
        return report | {"batch_id": None}

    if replace:
        conn.execute("DELETE FROM line_events WHERE source = 'previsionnel'")
        report["replaced"] = True
    cur = conn.execute(
        "INSERT INTO import_batches (filename, imported_at, rows_ok, rows_error, report) VALUES (?, ?, ?, ?, ?)",
        (filename, fmt(datetime.now()), len(valid), len(errors), json.dumps(report, ensure_ascii=False)))
    batch_id = cur.lastrowid
    conn.executemany(
        "INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime, work_ref, batch_id, "
        "limit_pct, note) VALUES (?, ?, ?, ?, ?, 'previsionnel', ?, ?, ?, ?, ?)",
        [(v["line_id"], v["start_ts"], v["end_ts"], v["status"], v["cause"], v["regime"], v["work_ref"], batch_id,
          v["limit_pct"], v["note"]) for v in valid])
    conn.commit()
    return report | {"batch_id": batch_id}
