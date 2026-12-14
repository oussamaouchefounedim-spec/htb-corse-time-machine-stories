"""Dated topology writes for the admin Dashboard. Simulation never imports this module to write.

Adding an asset sets commissioned_at (future → projet). Retiring it sets decommissioned_at (deposee).
Physical DELETE is refused when the asset has history (line_events) or, for a poste, incident lines.
"""
import json
import math
import re
import sqlite3

from fastapi import HTTPException
from pydantic import BaseModel, Field

from .config import settings
from .timeutil import fmt, now as now_fn, parse_ts

KINDS = ("poste", "centrale", "hydro", "interconnexion")
KIND_PREFIX = {"poste": "P", "centrale": "T", "hydro": "H", "interconnexion": "X"}
KIND_LABEL = {
    "poste": "Poste source 90 kV",
    "centrale": "Centrale thermique",
    "hydro": "Centrale hydraulique",
    "interconnexion": "Interconnexion (import)",
}


class SubstationIn(BaseModel):
    name: str = Field(max_length=80)
    kind: str
    lat: float
    lon: float
    voltage_kv: int | None = None
    load_mw: float | None = None
    source_mw: float | None = None
    backup_winter_mw: float | None = None
    backup_summer_mw: float | None = None
    transformers: list[dict] | None = None
    commissioned_at: str | None = None


class SubstationPatch(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    lat: float | None = None
    lon: float | None = None
    voltage_kv: int | None = None
    load_mw: float | None = None
    source_mw: float | None = None
    backup_winter_mw: float | None = None
    backup_summer_mw: float | None = None
    transformers: list[dict] | None = None


class AtBody(BaseModel):
    at: str = Field(max_length=32)


TECHS = ("aerien", "souterrain", "sous-marin", "hvdc")


class LineIn(BaseModel):
    from_id: str = Field(max_length=40)
    to_id: str = Field(max_length=40)
    name: str | None = Field(default=None, max_length=120)
    voltage_kv: int | None = None
    tech: str | None = None
    length_km: float | None = None
    capacity_mw: float | None = None
    current_a: float | None = None
    reactance_ohm_per_km: float | None = None
    normally_open: bool = False
    close_above_mw: float | None = None
    commissioned_at: str | None = None


class LinePatch(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    voltage_kv: int | None = None
    tech: str | None = None
    length_km: float | None = None
    capacity_mw: float | None = None
    current_a: float | None = None
    reactance_ohm_per_km: float | None = None
    normally_open: bool | None = None
    close_above_mw: float | None = None


def haversine_km(lat1, lon1, lat2, lon2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(a))


def audit(conn: sqlite3.Connection, action: str, asset_id: str | None, detail: dict, *, real: bool = True):
    """Log a Dashboard write. A real write discards the redo branch (undone=1 → 2)."""
    if real:
        conn.execute("UPDATE admin_audit SET undone=2 WHERE undone=1")
    conn.execute(
        "INSERT INTO admin_audit (ts, action, asset_id, detail, undone) VALUES (?,?,?,?,0)",
        (fmt(now_fn()), action, asset_id, json.dumps(detail, ensure_ascii=False)))


def next_substation_id(conn: sqlite3.Connection, kind: str) -> str:
    """Next free id with the kind prefix (P/T/H/X). Does not assume P01-style padding of the loaded dataset:
    EDF ids look like Poste12, so a new poste becomes P01 if no P+digits id exists yet."""
    prefix = KIND_PREFIX[kind]
    pat = re.compile(rf"^{re.escape(prefix)}(\d+)$", re.I)
    ids = [r[0] for r in conn.execute("SELECT id FROM substations")]
    nums, widths = [], []
    for i in ids:
        m = pat.match(i)
        if m:
            nums.append(int(m.group(1)))
            widths.append(len(m.group(1)))
    n = (max(nums) if nums else 0) + 1
    w = max(widths) if widths else 2
    while True:
        cand = f"{prefix}{n:0{w}d}"
        if not conn.execute("SELECT 1 FROM substations WHERE id=?", (cand,)).fetchone():
            return cand
        n += 1


def _at(value: str) -> str:
    try:
        return fmt(parse_ts(value))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


def _in_bounds(lat: float, lon: float):
    (lat0, lon0), (lat1, lon1) = settings()["map"]["bounds"]
    lo_lat, hi_lat = min(lat0, lat1), max(lat0, lat1)
    lo_lon, hi_lon = min(lon0, lon1), max(lon0, lon1)
    m = 0.4
    if not (lo_lat - m <= lat <= hi_lat + m and lo_lon - m <= lon <= hi_lon + m):
        raise HTTPException(400, "Position hors de l'emprise de la carte")


def _life(obj, t) -> str | None:
    c, d = obj.get("commissioned_at"), obj.get("decommissioned_at")
    if c and t < parse_ts(c):
        return "projet"
    if d and t >= parse_ts(d):
        return "deposee"
    return None


def _live_incident_lines(conn, sub_id: str, at: str) -> list:
    t = parse_ts(at)
    out = []
    for r in conn.execute("SELECT id, name, commissioned_at, decommissioned_at FROM lines WHERE from_id=? OR to_id=?",
                          (sub_id, sub_id)):
        row = dict(r)
        if _life(row, t) is None:
            out.append(row)
    return out


def _sub_row(conn, sid: str) -> dict:
    r = conn.execute("SELECT * FROM substations WHERE id=?", (sid,)).fetchone()
    if not r:
        raise HTTPException(404, "Poste inconnu")
    d = dict(r)
    d["transformers"] = json.loads(d["transformers"]) if d.get("transformers") else []
    return d


def _kind_defaults(data: SubstationIn) -> dict:
    if data.kind not in KINDS:
        raise HTTPException(400, f"Type inconnu (attendus : {', '.join(KINDS)})")
    _in_bounds(data.lat, data.lon)
    name = data.name.strip()
    if not name:
        raise HTTPException(400, "Nom obligatoire")
    if data.kind == "poste":
        if data.load_mw is None:
            raise HTTPException(400, "Charge (MW) obligatoire pour un poste source")
        return {"voltage_kv": data.voltage_kv or 90, "load_mw": data.load_mw, "source_mw": data.source_mw or 0}
    if data.kind in ("centrale", "hydro"):
        if data.source_mw is None:
            raise HTTPException(400, "Puissance (MW) obligatoire pour un parc de production")
        return {"voltage_kv": data.voltage_kv or 90, "load_mw": data.load_mw or 0, "source_mw": data.source_mw}
    if data.source_mw is None:
        raise HTTPException(400, "Puissance d'import (MW) obligatoire pour une interconnexion")
    u = data.voltage_kv or 150
    if u not in (150, 200):
        raise HTTPException(400, "Tension d'interconnexion : 150 ou 200 kV")
    return {"voltage_kv": u, "load_mw": data.load_mw or 0, "source_mw": data.source_mw}


def _trs(kind: str, raw) -> str:
    if not raw:
        return json.dumps([])
    out = []
    for i, t in enumerate(raw):
        if not isinstance(t, dict):
            raise HTTPException(400, "Transformateurs : liste d'objets {id, name, kv, mva}")
        out.append({
            "id": str(t.get("id") or f"TR{i + 1}")[:20],
            "name": str(t.get("name") or t.get("id") or f"TR{i + 1}")[:40],
            "kv": str(t.get("kv") or ("90/20 kV" if kind == "poste" else "11/90 kV"))[:20],
            "mva": float(t.get("mva") or 36),
        })
    return json.dumps(out)


def create_substation(conn: sqlite3.Connection, data: SubstationIn) -> dict:
    fields = _kind_defaults(data)
    sid = next_substation_id(conn, data.kind)
    commissioned = _at(data.commissioned_at) if data.commissioned_at else fmt(now_fn())
    conn.execute(
        "INSERT INTO substations (id, name, lat, lon, voltage_kv, kind, source_mw, load_mw, "
        "backup_winter_mw, backup_summer_mw, transformers, commissioned_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (sid, data.name.strip(), data.lat, data.lon, fields["voltage_kv"], data.kind,
         fields["source_mw"], fields["load_mw"], data.backup_winter_mw, data.backup_summer_mw,
         _trs(data.kind, data.transformers), commissioned))
    row = _sub_row(conn, sid)
    audit(conn, "create_substation", sid, {"after": _snap_sub(row)})
    conn.commit()
    return row


def patch_substation(conn: sqlite3.Connection, sid: str, data: SubstationPatch) -> dict:
    cur = _sub_row(conn, sid)
    patch = data.model_dump(exclude_unset=True)
    old_lat, old_lon = cur["lat"], cur["lon"]
    if "lat" in patch or "lon" in patch:
        _in_bounds(patch.get("lat", cur["lat"]), patch.get("lon", cur["lon"]))
    if "voltage_kv" in patch and cur["kind"] == "interconnexion" and patch["voltage_kv"] not in (150, 200):
        raise HTTPException(400, "Tension d'interconnexion : 150 ou 200 kV")
    if "transformers" in patch:
        patch["transformers"] = _trs(cur["kind"], patch["transformers"])
    if "name" in patch:
        patch["name"] = (patch["name"] or "").strip()
        if not patch["name"]:
            raise HTTPException(400, "Nom obligatoire")
    allowed = {"name", "lat", "lon", "voltage_kv", "load_mw", "source_mw",
               "backup_winter_mw", "backup_summer_mw", "transformers"}
    sql = {k: v for k, v in patch.items() if k in allowed}
    if not sql:
        return cur
    before = _snap_sub(cur)
    cols = ", ".join(f"{k}=?" for k in sql)
    conn.execute(f"UPDATE substations SET {cols} WHERE id=?", (*sql.values(), sid))
    if "lat" in sql or "lon" in sql:
        _nudge_line_ends(conn, sid, sql.get("lat", old_lat), sql.get("lon", old_lon))
    after = _snap_sub(_sub_row(conn, sid))
    audit(conn, "patch_substation", sid, {"before": before, "after": after})
    conn.commit()
    return _sub_row(conn, sid)


def _nudge_line_ends(conn, sid: str, lat: float, lon: float):
    """Keep stored polylines attached when an admin drags a poste (geometry is otherwise frozen)."""
    for r in conn.execute("SELECT id, from_id, to_id, geometry FROM lines WHERE from_id=? OR to_id=?", (sid, sid)):
        if not r["geometry"]:
            continue
        geom = json.loads(r["geometry"])
        if r["from_id"] == sid:
            geom[0] = [lat, lon]
        if r["to_id"] == sid:
            geom[-1] = [lat, lon]
        conn.execute("UPDATE lines SET geometry=? WHERE id=?", (json.dumps(geom), r["id"]))


def decommission_substation(conn: sqlite3.Connection, sid: str, at: str) -> dict:
    cur = _sub_row(conn, sid)
    at = _at(at)
    live = _live_incident_lines(conn, sid, at)
    if live:
        names = ", ".join(r["name"] or r["id"] for r in live[:8])
        raise HTTPException(409, f"Déposer d'abord les lignes encore en service ({names})")
    before = _snap_sub(cur)
    conn.execute("UPDATE substations SET decommissioned_at=? WHERE id=?", (at, sid))
    after = _snap_sub(_sub_row(conn, sid))
    audit(conn, "decommission_substation", sid, {"before": before, "after": after, "at": at})
    conn.commit()
    return _sub_row(conn, sid)


def delete_substation(conn: sqlite3.Connection, sid: str) -> dict:
    cur = _sub_row(conn, sid)
    linked = conn.execute("SELECT id, name FROM lines WHERE from_id=? OR to_id=? ORDER BY name", (sid, sid)).fetchall()
    if linked:
        names = ", ".join((r["name"] or r["id"]) for r in linked[:6])
        more = f" et {len(linked) - 6} autre(s)" if len(linked) > 6 else ""
        raise HTTPException(409, f"Suppression impossible : {len(linked)} ligne(s) encore reli\u00e9e(s) au poste ({names}{more}). Supprimez d'abord les lignes cr\u00e9\u00e9es dans le Dashboard. Pour un ouvrage de r\u00e9f\u00e9rence, utilisez 'D\u00e9poser' sur la ligne puis le poste.")
    before = _snap_sub(cur)
    weekly_loads = _substation_weekly_loads(conn, sid)
    _delete_substation_bundle(conn, sid, weekly_loads)
    audit(conn, "delete_substation", sid, {"before": before, "weekly_loads": weekly_loads})
    conn.commit()
    return {"ok": True, "id": sid}


def estimated_length_km(a: dict, b: dict) -> float:
    detour = settings().get("planner", {}).get("detour_factor", 1.15)
    return round(haversine_km(a["lat"], a["lon"], b["lat"], b["lon"]) * detour, 2)


def capacity_from_amps(voltage_kv: float, amps: float) -> float:
    pf = settings()["analysis"]["transformer_power_factor"]
    return round((3 ** 0.5) * voltage_kv * amps * pf / 1000, 1)


def next_line_id(conn: sqlite3.Connection, from_id: str, to_id: str) -> str:
    base = f"L-{from_id}-{to_id}"
    existing = {r[0] for r in conn.execute(
        "SELECT id FROM lines WHERE id = ? OR id LIKE ?", (base, base + "-%"))}
    if base not in existing:
        return base
    n = 2
    while f"{base}-{n}" in existing:
        n += 1
    return f"{base}-{n}"


def _line_row(conn, lid: str) -> dict:
    r = conn.execute("SELECT * FROM lines WHERE id=?", (lid,)).fetchone()
    if not r:
        raise HTTPException(404, "Ligne inconnue")
    d = dict(r)
    if d.get("geometry"):
        d["geometry"] = json.loads(d["geometry"])
    d["normally_open"] = bool(d.get("normally_open"))
    return d


def _live_sub(conn, sid: str, at: str) -> dict:
    r = conn.execute("SELECT * FROM substations WHERE id=?", (sid,)).fetchone()
    if not r:
        raise HTTPException(400, f"Poste inconnu : {sid}")
    row = dict(r)
    if _life(row, parse_ts(at)) is not None:
        raise HTTPException(400, f"Le poste {sid} n'est pas en service à la date de mise en service")
    return row


def _suggest_tech(a: dict, b: dict) -> str:
    """Aerial by default; submarine / HVDC when one end is an interconnection."""
    ic = a if a.get("kind") == "interconnexion" else b if b.get("kind") == "interconnexion" else None
    if not ic:
        return "aerien"
    return "hvdc" if ic.get("voltage_kv") == 200 else "sous-marin"


def _pick_voltage(explicit: int | None, spec: dict, a: dict, b: dict) -> int:
    allowed = spec.get("voltages_kv") or [90]
    if explicit is not None:
        return explicit
    for end in (a, b):
        u = end.get("voltage_kv")
        if end.get("kind") == "interconnexion" and u in allowed:
            return int(u)
    return int(allowed[0])


def _tech_defaults(tech: str | None, a: dict, b: dict) -> dict:
    types = settings().get("line_types") or {}
    t = tech or _suggest_tech(a, b)
    if t not in TECHS or t not in types:
        raise HTTPException(400, f"Type de câble inconnu (attendus : {', '.join(TECHS)})")
    spec = types[t]
    return {"tech": t, "capacity_mw": spec.get("capacity_mw") or 80, "spec": spec}


def create_line(conn: sqlite3.Connection, data: LineIn, *, commit: bool = True, write_audit: bool = True) -> dict:
    if data.from_id == data.to_id:
        raise HTTPException(400, "Les deux extrémités doivent être distinctes")
    commissioned = _at(data.commissioned_at) if data.commissioned_at else fmt(now_fn())
    a, b = _live_sub(conn, data.from_id, commissioned), _live_sub(conn, data.to_id, commissioned)
    defs = _tech_defaults(data.tech, a, b)
    voltage = _pick_voltage(data.voltage_kv, defs["spec"], a, b)
    if data.current_a is not None and data.capacity_mw is None:
        capacity = capacity_from_amps(voltage, data.current_a)
    else:
        capacity = data.capacity_mw if data.capacity_mw is not None else defs["capacity_mw"]
    length = data.length_km if data.length_km is not None else estimated_length_km(a, b)
    if length <= 0:
        raise HTTPException(400, "Longueur (km) invalide")
    name = (data.name or "").strip() or f"{a['name']} – {b['name']}"
    lid = next_line_id(conn, data.from_id, data.to_id)
    geom = json.dumps([[a["lat"], a["lon"]], [b["lat"], b["lon"]]])
    conn.execute(
        "INSERT INTO lines (id, name, from_id, to_id, voltage_kv, tech, length_km, capacity_mw, "
        "normally_open, close_above_mw, commissioned_at, geometry, reactance_ohm_per_km) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (lid, name, data.from_id, data.to_id, voltage, defs["tech"], length, capacity,
         int(bool(data.normally_open)), data.close_above_mw, commissioned, geom,
         data.reactance_ohm_per_km))
    row = _line_row(conn, lid)
    if write_audit:
        audit(conn, "create_line", lid, {"after": _snap_line(row)})
    if commit:
        conn.commit()
    return row


def patch_line(conn: sqlite3.Connection, lid: str, data: LinePatch) -> dict:
    cur = _line_row(conn, lid)
    patch = data.model_dump(exclude_unset=True)
    if "tech" in patch:
        _tech_defaults(patch["tech"], {}, {})
    if "name" in patch:
        patch["name"] = (patch["name"] or "").strip()
        if not patch["name"]:
            raise HTTPException(400, "Nom obligatoire")
    if patch.get("current_a") is not None and "capacity_mw" not in patch:
        u = patch.get("voltage_kv", cur["voltage_kv"]) or 90
        patch["capacity_mw"] = capacity_from_amps(u, patch["current_a"])
    patch.pop("current_a", None)
    if "normally_open" in patch:
        patch["normally_open"] = int(bool(patch["normally_open"]))
    allowed = {"name", "voltage_kv", "tech", "length_km", "capacity_mw", "reactance_ohm_per_km",
               "normally_open", "close_above_mw"}
    sql = {k: v for k, v in patch.items() if k in allowed}
    if not sql:
        return cur
    before = _snap_line(cur)
    cols = ", ".join(f"{k}=?" for k in sql)
    conn.execute(f"UPDATE lines SET {cols} WHERE id=?", (*sql.values(), lid))
    after = _snap_line(_line_row(conn, lid))
    audit(conn, "patch_line", lid, {"before": before, "after": after})
    conn.commit()
    return _line_row(conn, lid)


def decommission_line(conn: sqlite3.Connection, lid: str, at: str, *, commit: bool = True, write_audit: bool = True) -> dict:
    cur = _line_row(conn, lid)
    at = _at(at)
    before = _snap_line(cur)
    conn.execute("UPDATE lines SET decommissioned_at=? WHERE id=?", (at, lid))
    after = _snap_line(_line_row(conn, lid))
    if write_audit:
        audit(conn, "decommission_line", lid, {"before": before, "after": after, "at": at})
    if commit:
        conn.commit()
    return _line_row(conn, lid)


def delete_line(conn: sqlite3.Connection, lid: str) -> dict:
    cur = _line_row(conn, lid)
    n = conn.execute("SELECT COUNT(*) FROM line_events WHERE line_id=?", (lid,)).fetchone()[0]
    if n and not _line_created_by_admin(conn, lid):
        raise HTTPException(409, f"Suppression impossible : ligne de r\u00e9f\u00e9rence avec {n} entr\u00e9e(s) d\u0027historique. Utilisez l\u0027action D\u00e9poser pour conserver ces donn\u00e9es.")
    before = _snap_line(cur)
    events, constraints = _line_dependents(conn, lid)
    _delete_line_bundle(conn, lid, events, constraints)
    audit(conn, "delete_line", lid, {"before": before, "events": events, "line_constraints": constraints})
    conn.commit()
    return {"ok": True, "id": lid}


def _line_created_by_admin(conn: sqlite3.Connection, lid: str) -> bool:
    """Use the Dashboard audit trail to distinguish removable user-created lines from reference assets."""
    if conn.execute(
        "SELECT 1 FROM admin_audit WHERE action='create_line' AND asset_id=? AND undone<>1 LIMIT 1", (lid,)
    ).fetchone():
        return True
    # A connection proposal can create more than one line in a single audited action.
    for row in conn.execute("SELECT detail FROM admin_audit WHERE action='apply_connection' AND undone<>1"):
        try:
            detail = json.loads(row[0] or "{}")
        except (TypeError, json.JSONDecodeError):
            continue
        if any(isinstance(item, dict) and item.get("id") == lid for item in detail.get("created", [])):
            return True
    return False


def _substation_weekly_loads(conn: sqlite3.Connection, sid: str) -> list[dict]:
    return [dict(r) for r in conn.execute(
        "SELECT week, load_mw FROM substation_load_weekly WHERE substation_id=? ORDER BY week", (sid,)
    )]


def _delete_substation_bundle(conn: sqlite3.Connection, sid: str, weekly_loads: list[dict], *, verify=False):
    """Delete weekly load rows with a poste so delete/undo/redo preserves imported reference data."""
    if verify and _substation_weekly_loads(conn, sid) != weekly_loads:
        raise HTTPException(409, "Weekly load data changed since undo; cannot safely redo this deletion.")
    conn.execute("DELETE FROM substation_load_weekly WHERE substation_id=?", (sid,))
    conn.execute("DELETE FROM substations WHERE id=?", (sid,))


def _restore_substation_weekly_loads(conn: sqlite3.Connection, sid: str, weekly_loads: list[dict]):
    conn.executemany(
        "INSERT INTO substation_load_weekly (substation_id, week, load_mw) VALUES (?,?,?)",
        [(sid, item["week"], item["load_mw"]) for item in weekly_loads],
    )


def _line_dependents(conn: sqlite3.Connection, lid: str) -> tuple[list[dict], list[dict]]:
    events = [dict(r) for r in conn.execute("SELECT * FROM line_events WHERE line_id=? ORDER BY id", (lid,))]
    constraints = [dict(r) for r in conn.execute("SELECT * FROM line_constraints WHERE line_id=? ORDER BY num", (lid,))]
    return events, constraints


def _delete_line_bundle(conn: sqlite3.Connection, lid: str, events: list[dict], constraints: list[dict], *, verify=False):
    """Delete a line and its dependent annotations. Snapshots make a Dashboard delete fully undoable."""
    if verify:
        actual_events, actual_constraints = _line_dependents(conn, lid)
        if actual_events != events or actual_constraints != constraints:
            raise HTTPException(409, "Impossible de r\u00e9tablir la suppression : l\u0027historique de la ligne a chang\u00e9 depuis l\u0027annulation.")
    conn.execute("DELETE FROM line_events WHERE line_id=?", (lid,))
    conn.execute("DELETE FROM line_constraints WHERE line_id=?", (lid,))
    conn.execute("DELETE FROM lines WHERE id=?", (lid,))


def _restore_line_dependents(conn: sqlite3.Connection, lid: str, events: list[dict], constraints: list[dict]):
    for event in events:
        conn.execute(
            "INSERT INTO line_events (id,line_id,start_ts,end_ts,status,cause,source,regime,work_ref,batch_id,note,limit_pct) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            tuple(event.get(k) for k in ("id", "line_id", "start_ts", "end_ts", "status", "cause", "source", "regime", "work_ref", "batch_id", "note", "limit_pct")),
        )
    for constraint in constraints:
        conn.execute("INSERT INTO line_constraints (line_id,num,text) VALUES (?,?,?)",
                     (lid, constraint["num"], constraint["text"]))


SUB_COLS = (
    "id", "name", "lat", "lon", "voltage_kv", "kind", "source_mw", "source_from", "source_until",
    "commissioned_at", "decommissioned_at", "load_mw", "transformers", "backup_winter_mw", "backup_summer_mw",
)
LINE_COLS = (
    "id", "name", "from_id", "to_id", "voltage_kv", "tech", "length_km", "capacity_mw", "link_group",
    "commissioned_at", "decommissioned_at", "geometry", "normally_open", "close_above_mw", "reactance_ohm_per_km",
)

ACTION_LABELS = {
    "create_substation": "création du poste {name}",
    "patch_substation": "modification du poste {name}",
    "decommission_substation": "dépose du poste {name}",
    "delete_substation": "suppression du poste {name}",
    "create_line": "création de la ligne {name}",
    "patch_line": "modification de la ligne {name}",
    "decommission_line": "dépose de la ligne {name}",
    "delete_line": "suppression de la ligne {name}",
    "apply_connection": "raccordement de {name}",
}


def _as_dict(row) -> dict:
    return dict(row) if row is not None and not isinstance(row, dict) else (row or {})


def _snap_sub(row) -> dict:
    d = _as_dict(row)
    tr = d.get("transformers")
    if isinstance(tr, str):
        d["transformers"] = json.loads(tr) if tr else []
    return {k: d.get(k) for k in SUB_COLS}


def _snap_line(row) -> dict:
    d = _as_dict(row)
    geom = d.get("geometry")
    if isinstance(geom, str) and geom:
        d["geometry"] = json.loads(geom)
    d["normally_open"] = bool(d.get("normally_open"))
    return {k: d.get(k) for k in LINE_COLS}


def _encode_sub(snap: dict) -> dict:
    d = dict(snap)
    tr = d.get("transformers")
    if isinstance(tr, (list, dict)):
        d["transformers"] = json.dumps(tr, ensure_ascii=False)
    elif not tr:
        d["transformers"] = json.dumps([])
    return d


def _encode_line(snap: dict) -> dict:
    d = dict(snap)
    geom = d.get("geometry")
    if isinstance(geom, list):
        d["geometry"] = json.dumps(geom)
    d["normally_open"] = int(bool(d.get("normally_open")))
    return d


def _insert(conn: sqlite3.Connection, table: str, cols: tuple[str, ...], snap: dict):
    enc = _encode_sub(snap) if table == "substations" else _encode_line(snap)
    conn.execute(
        f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        [enc.get(k) for k in cols])


def _parse_detail(row) -> dict:
    try:
        return json.loads(_as_dict(row).get("detail") or "{}")
    except json.JSONDecodeError:
        return {}


def _ids(items) -> list[str]:
    out = []
    for x in items or []:
        if isinstance(x, dict):
            i = x.get("id")
            if i:
                out.append(i)
        elif x:
            out.append(str(x))
    return out


def _snaps(items) -> list[dict]:
    return [x for x in (items or []) if isinstance(x, dict) and x.get("id")]


def _hint(row) -> dict:
    d = _as_dict(row)
    detail = _parse_detail(d)
    after, before = detail.get("after") or {}, detail.get("before") or {}
    name = None
    for blob in (after, before, detail):
        if isinstance(blob, dict) and blob.get("name"):
            name = blob["name"]
            break
    name = name or d.get("asset_id") or ""
    tmpl = ACTION_LABELS.get(d["action"], d["action"])
    return {"id": d["id"], "action": d["action"], "label": tmpl.format(name=name)}


def peek_undo(conn: sqlite3.Connection):
    return conn.execute(
        "SELECT * FROM admin_audit WHERE undone=0 AND action NOT IN ('undo','redo') ORDER BY id DESC LIMIT 1"
    ).fetchone()


def peek_redo(conn: sqlite3.Connection):
    return conn.execute(
        "SELECT * FROM admin_audit WHERE undone=1 ORDER BY undo_seq DESC, id DESC LIMIT 1"
    ).fetchone()


def history_state(conn: sqlite3.Connection) -> dict:
    u, r = peek_undo(conn), peek_redo(conn)
    return {"undo": _hint(u) if u else None, "redo": _hint(r) if r else None}


def _require_before(detail: dict, action: str) -> dict:
    before = detail.get("before")
    if not isinstance(before, dict) or not before.get("id"):
        raise HTTPException(409, f"Journal incomplet : impossible d'annuler « {ACTION_LABELS.get(action, action)} »")
    return before


def _delete_line_raw(conn, lid: str):
    n = conn.execute("SELECT COUNT(*) FROM line_events WHERE line_id=?", (lid,)).fetchone()[0]
    if n:
        raise HTTPException(409, "Impossible d'annuler : la ligne a un historique")
    conn.execute("DELETE FROM lines WHERE id=?", (lid,))


def _delete_sub_raw(conn, sid: str):
    n = conn.execute("SELECT COUNT(*) FROM lines WHERE from_id=? OR to_id=?", (sid, sid)).fetchone()[0]
    if n:
        raise HTTPException(409, "Impossible d'annuler : le poste a encore des lignes")
    conn.execute("DELETE FROM substations WHERE id=?", (sid,))


def _restore_sub(conn, snap: dict):
    if conn.execute("SELECT 1 FROM substations WHERE id=?", (snap["id"],)).fetchone():
        enc = _encode_sub(snap)
        cols = [c for c in SUB_COLS if c != "id"]
        conn.execute(
            f"UPDATE substations SET {', '.join(f'{c}=?' for c in cols)} WHERE id=?",
            [enc.get(c) for c in cols] + [snap["id"]])
        _nudge_line_ends(conn, snap["id"], snap["lat"], snap["lon"])
    else:
        _insert(conn, "substations", SUB_COLS, snap)


def _restore_line(conn, snap: dict):
    if conn.execute("SELECT 1 FROM lines WHERE id=?", (snap["id"],)).fetchone():
        enc = _encode_line(snap)
        cols = [c for c in LINE_COLS if c != "id"]
        conn.execute(
            f"UPDATE lines SET {', '.join(f'{c}=?' for c in cols)} WHERE id=?",
            [enc.get(c) for c in cols] + [snap["id"]])
    else:
        _insert(conn, "lines", LINE_COLS, snap)


def _apply_entry(conn: sqlite3.Connection, row, *, forward: bool):
    """Re-apply (forward) or invert an audit row. Does not commit."""
    d = _as_dict(row)
    action, asset_id, detail = d["action"], d["asset_id"], _parse_detail(d)
    after, before = detail.get("after"), detail.get("before")

    if action == "create_substation":
        if forward:
            snap = after if isinstance(after, dict) else None
            if not snap or not snap.get("id"):
                raise HTTPException(409, "Journal incomplet : impossible de rétablir ce poste")
            _restore_sub(conn, snap)
        else:
            _delete_sub_raw(conn, asset_id)
    elif action == "patch_substation":
        snap = (after if forward else before) if isinstance(after if forward else before, dict) else None
        if not snap or not snap.get("id"):
            raise HTTPException(409, "Journal incomplet : impossible d'annuler cette modification")
        _restore_sub(conn, snap)
    elif action == "decommission_substation":
        snap = (after if forward else before) if isinstance((after if forward else before), dict) else None
        if snap and snap.get("id"):
            _restore_sub(conn, snap)
        elif not forward:
            conn.execute("UPDATE substations SET decommissioned_at=NULL WHERE id=?", (asset_id,))
        else:
            at = detail.get("at")
            if not at:
                raise HTTPException(409, "Journal incomplet : impossible de rétablir cette dépose")
            conn.execute("UPDATE substations SET decommissioned_at=? WHERE id=?", (at, asset_id))
    elif action == "delete_substation":
        if forward:
            _delete_substation_bundle(conn, asset_id, detail.get("weekly_loads", []), verify=True)
        else:
            _restore_sub(conn, _require_before(detail, action))
            _restore_substation_weekly_loads(conn, asset_id, detail.get("weekly_loads", []))
    elif action == "create_line":
        if forward:
            snap = after if isinstance(after, dict) else None
            if not snap or not snap.get("id"):
                raise HTTPException(409, "Journal incomplet : impossible de rétablir cette ligne")
            _restore_line(conn, snap)
        else:
            _delete_line_raw(conn, asset_id)
    elif action == "patch_line":
        snap = (after if forward else before) if isinstance(after if forward else before, dict) else None
        if not snap or not snap.get("id"):
            raise HTTPException(409, "Journal incomplet : impossible d'annuler cette modification")
        _restore_line(conn, snap)
    elif action == "decommission_line":
        snap = (after if forward else before) if isinstance((after if forward else before), dict) else None
        if snap and snap.get("id"):
            _restore_line(conn, snap)
        elif not forward:
            conn.execute("UPDATE lines SET decommissioned_at=NULL WHERE id=?", (asset_id,))
        else:
            at = detail.get("at")
            if not at:
                raise HTTPException(409, "Journal incomplet : impossible de rétablir cette dépose")
            conn.execute("UPDATE lines SET decommissioned_at=? WHERE id=?", (at, asset_id))
    elif action == "delete_line":
        if forward:
            _delete_line_bundle(conn, asset_id, detail.get("events", []), detail.get("line_constraints", []), verify=True)
        else:
            _restore_line(conn, _require_before(detail, action))
            _restore_line_dependents(conn, asset_id, detail.get("events", []), detail.get("line_constraints", []))
    elif action == "apply_connection":
        created, dropped = detail.get("created") or [], detail.get("decommissioned") or []
        if forward:
            for snap in _snaps(created):
                _restore_line(conn, snap)
            at = detail.get("at")
            for x in dropped:
                lid = x["id"] if isinstance(x, dict) else x
                if isinstance(x, dict) and x.get("id"):
                    gone = dict(x)
                    gone["decommissioned_at"] = at or gone.get("decommissioned_at")
                    _restore_line(conn, gone)
                elif lid:
                    conn.execute("UPDATE lines SET decommissioned_at=? WHERE id=?", (at, lid))
        else:
            for lid in reversed(_ids(created)):
                _delete_line_raw(conn, lid)
            for snap in _snaps(dropped):
                _restore_line(conn, snap)
            if not _snaps(dropped):
                for lid in _ids(dropped):
                    conn.execute("UPDATE lines SET decommissioned_at=NULL WHERE id=?", (lid,))
    else:
        raise HTTPException(409, f"Action non annulable : {action}")


def undo_last(conn: sqlite3.Connection) -> dict:
    row = peek_undo(conn)
    if not row:
        raise HTTPException(404, "Rien à annuler")
    seq = (conn.execute("SELECT COALESCE(MAX(undo_seq), 0) FROM admin_audit").fetchone()[0] or 0) + 1
    try:
        _apply_entry(conn, row, forward=False)
        conn.execute("UPDATE admin_audit SET undone=1, undo_seq=? WHERE id=?", (seq, row["id"]))
        audit(conn, "undo", row["asset_id"], {"target": row["id"], "action": row["action"]}, real=False)
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    return {"ok": True, "undid": _hint(row), **history_state(conn)}


def redo_last(conn: sqlite3.Connection) -> dict:
    row = peek_redo(conn)
    if not row:
        raise HTTPException(404, "Rien à rétablir")
    try:
        _apply_entry(conn, row, forward=True)
        conn.execute("UPDATE admin_audit SET undone=0, undo_seq=NULL WHERE id=?", (row["id"],))
        audit(conn, "redo", row["asset_id"], {"target": row["id"], "action": row["action"]}, real=False)
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    return {"ok": True, "redid": _hint(row), **history_state(conn)}
