"""Propose a connection of a poste to the existing HTB network (graph search, no AI).

Read only until the admin applies an option. Each candidate is evaluated inside a SAVEPOINT
that is rolled back (same pattern as risks.suggest_shift). Nothing is written until apply.
"""
from datetime import datetime
from itertools import combinations

from fastapi import HTTPException

from . import admin_network as an
from . import loops
from .config import settings
from .propose import MAX_EVAL
from .scenarios import RANK_KEYS, _public, summary
from .service import full_state
from .timeutil import fmt, parse_ts

MAIN_KEYS = RANK_KEYS[:4]
TOP = 3


def _planner_cfg() -> dict:
    return settings().get("planner") or {"neighbours": 5, "max_km": 60, "detour_factor": 1.15}


def _fingerprint(create: list, decommission: list) -> tuple:
    pairs = tuple(sorted((c["from_id"], c["to_id"]) for c in create))
    drops = tuple(sorted(d["id"] if isinstance(d, dict) else d for d in decommission))
    return (pairs, drops)


def _line_draft(a: dict, b: dict) -> dict:
    sea = a["kind"] == "interconnexion" or b["kind"] == "interconnexion"
    tech = "sous-marin" if sea else "aerien"
    spec = (settings().get("line_types") or {}).get(tech) or {"capacity_mw": 80, "cost_keur_per_km": 250}
    voltage = 90
    if sea:
        voltage = (a["voltage_kv"] if a["kind"] == "interconnexion" else b["voltage_kv"]) or 150
    km = an.estimated_length_km(a, b)
    return {
        "from_id": a["id"], "to_id": b["id"], "from_name": a["name"], "to_name": b["name"],
        "tech": tech, "length_km": km, "capacity_mw": spec.get("capacity_mw") or 80,
        "voltage_kv": voltage,
        "cost_keur": round(km * (spec.get("cost_keur_per_km") or 0), 1),
    }


def _neighbours(conn, target: dict, t: datetime, k: int, max_km: float) -> list[dict]:
    out = []
    for r in conn.execute("SELECT * FROM substations"):
        row = dict(r)
        if row["id"] == target["id"] or an._life(row, t) is not None:
            continue
        km = an.haversine_km(target["lat"], target["lon"], row["lat"], row["lon"])
        if km <= max_km:
            out.append((km, row["id"], row))
    out.sort()
    return [row for _, _, row in out[:k]]


def _live_lines(conn, t: datetime) -> list[dict]:
    out = []
    for r in conn.execute("SELECT * FROM lines"):
        row = dict(r)
        if an._life(row, t) is not None:
            continue
        if row.get("normally_open"):
            continue
        out.append(row)
    return out


def _candidates(conn, target: dict, t: datetime) -> list[dict]:
    cfg = _planner_cfg()
    nbs = _neighbours(conn, target, t, int(cfg.get("neighbours") or 5), float(cfg.get("max_km") or 60))
    nb_ids = {n["id"] for n in nbs}
    cands = []
    for n in nbs:
        cands.append({"kind": "antenna", "create": [_line_draft(target, n)], "decommission": []})
    for n1, n2 in combinations(nbs, 2):
        cands.append({"kind": "double", "create": [_line_draft(target, n1), _line_draft(target, n2)],
                      "decommission": []})
    subs = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM substations")}
    for line in _live_lines(conn, t):
        a, b = subs.get(line["from_id"]), subs.get(line["to_id"])
        if not a or not b or target["id"] in (a["id"], b["id"]):
            continue
        if a["id"] not in nb_ids and b["id"] not in nb_ids:
            continue
        if an._life(a, t) is not None or an._life(b, t) is not None:
            continue
        ka = an.haversine_km(target["lat"], target["lon"], a["lat"], a["lon"])
        kb = an.haversine_km(target["lat"], target["lon"], b["lat"], b["lon"])
        if ka > cfg.get("max_km", 60) or kb > cfg.get("max_km", 60):
            continue
        cands.append({
            "kind": "cut_in",
            "create": [_line_draft(a, target), _line_draft(target, b)],
            "decommission": [{"id": line["id"], "name": line["name"]}],
        })
    return cands


def _reasons(kind: str, target: dict, cand: dict, s0: dict, s1: dict, paths: int, n1: bool) -> list[str]:
    out = []
    names = ", ".join(f"{c['from_name']} – {c['to_name']}" for c in cand["create"])
    if kind == "antenna":
        out.append(f"Antenne vers {cand['create'][0]['to_name']} — N-1 non garanti (un seul chemin)")
    elif kind == "double":
        out.append(f"Double antenne : {names}")
    else:
        drop = cand["decommission"][0]["name"] if cand["decommission"] else ""
        out.append(f"Entrée en coupure de {drop} : {names} ; la ligne existante est déposée à la même date")
    if n1:
        out.append("N-1 fragile : un seul chemin d'alimentation")
    out.append(f"Chemins indépendants vers {target['name']} : {paths}")
    for key, label, unit in (("postes_non_alimentes", "Postes non alimentés", ""),
                             ("hta_deficit_mw", "Déficit de reprise HTA", " MW"),
                             ("shed_mw", "Puissance non desservie", " MW"),
                             ("overloads", "Surcharges", ""),
                             ("postes_n1_fragiles", "Postes en N-1 non garanti", ""),
                             ("max_loading_pct", "Ligne la plus chargée", " %")):
        if s1.get(key) != s0.get(key) and s0.get(key) is not None and s1.get(key) is not None:
            out.append(f"{label} : {s0[key]}{unit} → {s1[key]}{unit}")
    return out


def _eval_candidate(conn, cand: dict, t: datetime, at: str, b0: dict, s0: dict) -> dict | None:
    drafts = [an.LineIn(
        from_id=c["from_id"], to_id=c["to_id"], tech=c["tech"], length_km=c["length_km"],
        capacity_mw=c["capacity_mw"], voltage_kv=c["voltage_kv"], commissioned_at=at,
    ) for c in cand["create"]]
    conn.execute("SAVEPOINT planner_dry_run")
    try:
        created = []
        for d in drafts:
            created.append(an.create_line(conn, d, commit=False, write_audit=False))
        for drop in cand["decommission"]:
            an.decommission_line(conn, drop["id"], at, commit=False, write_audit=False)
        st = full_state(conn, t, use_measured=False)
    finally:
        conn.execute("ROLLBACK TO planner_dry_run")
        conn.execute("RELEASE planner_dry_run")
    b1 = loops._summary(st)
    if loops._new_critical(b0, b1):
        return None
    s1 = summary(st)
    if tuple(s1[k] for k in MAIN_KEYS) > tuple(s0[k] for k in MAIN_KEYS):
        return None
    return {**cand, "_created": created, "_state": st, "_summary": s1}


def _public_option(cand: dict, target_id: str, s0: dict) -> dict:
    st = cand["_state"]
    sub = next(s for s in st["substations"] if s["id"] == target_id)
    paths = sub.get("paths") or 0
    securise = sub.get("security") == "securise"
    n1 = cand["kind"] == "antenna" or sub.get("security") == "n1_fragile"
    s1 = cand["_summary"]
    cost = round(sum(c["cost_keur"] for c in cand["create"]), 1)
    km = round(sum(c["length_km"] for c in cand["create"]), 2)
    create = [{**c, "id": row["id"]} for c, row in zip(cand["create"], cand["_created"])]
    delta = {k: round((s1[k] - s0[k]), 1) if isinstance(s1.get(k), (int, float)) and isinstance(s0.get(k), (int, float))
             else None for k in _public(s1)}
    target = next(s for s in st["substations"] if s["id"] == target_id)
    return {
        "kind": cand["kind"],
        "n1_fragile": n1,
        "securise": securise,
        "paths": paths,
        "security": sub.get("security"),
        "km": km,
        "cost_keur": cost,
        "create": create,
        "decommission": cand["decommission"],
        "summary": _public(s1),
        "delta": delta,
        "reasons": _reasons(cand["kind"], target, cand, s0, s1, paths, n1),
    }


def _rank(opt: dict) -> tuple:
    sm = opt["summary"]
    rank = tuple(sm[k] for k in RANK_KEYS)
    ids = ",".join(sorted(c["id"] for c in opt["create"]))
    # After RANK_KEYS, keep existing lines (cut-in decommissions) then cost, then fewer new lines.
    return (0 if opt["securise"] else 1, rank, len(opt["decommission"]), opt["cost_keur"],
            len(opt["create"]), sm.get("max_loading_pct") or 0, ids)


def suggest_connection(conn, sid: str, at: str | None) -> dict:
    """Read only. Returns the 3 best options (or fewer) to connect or reinforce a poste."""
    at = an._at(at) if at else fmt(an.now_fn())
    t = parse_ts(at)
    target = an._sub_row(conn, sid)
    if an._life(target, t) is not None:
        raise HTTPException(400, "Le poste n'est pas en service à cette date")
    n_lines = conn.execute("SELECT COUNT(*) FROM lines").fetchone()[0]
    n_subs = conn.execute("SELECT COUNT(*) FROM substations").fetchone()[0]
    base = full_state(conn, t, use_measured=False)
    s0, b0 = summary(base), loops._summary(base)
    cands = _candidates(conn, target, t)
    old = conn.isolation_level
    conn.isolation_level = None
    kept = []
    try:
        for cand in cands[:MAX_EVAL]:
            got = _eval_candidate(conn, cand, t, at, b0, s0)
            if got:
                kept.append(_public_option(got, sid, s0))
    finally:
        conn.isolation_level = old
    kept.sort(key=_rank)
    options = kept[:TOP]
    any_sec = any(o["securise"] for o in options)
    cfg = _planner_cfg()
    return {
        "at": at,
        "substation_id": sid,
        "baseline": _public(s0),
        "options": options,
        "none_securise": not any_sec,
        "message": None if any_sec else (
            f"Aucune option n'atteint un N-1 sécurisé dans le rayon de {cfg.get('max_km', 60)} km. "
            "Les antennes restent N-1 fragiles."
        ),
        "counts_unchanged": (
            conn.execute("SELECT COUNT(*) FROM lines").fetchone()[0] == n_lines
            and conn.execute("SELECT COUNT(*) FROM substations").fetchone()[0] == n_subs
        ),
    }


def apply_connection(conn, sid: str, body: dict) -> dict:
    """Revalidate the option against a fresh suggest, then write lines + decommission in one transaction."""
    at = body.get("at")
    suggested = suggest_connection(conn, sid, at)
    at = suggested["at"]
    want = _fingerprint(body.get("create") or [], body.get("decommission") or [])
    match = next((o for o in suggested["options"] if _fingerprint(o["create"], o["decommission"]) == want), None)
    if match is None:
        raise HTTPException(409, "Option refusée : le réseau a changé, relancez la proposition")
    created, dropped, dropped_before = [], [], []
    try:
        for c in match["create"]:
            created.append(an.create_line(conn, an.LineIn(
                from_id=c["from_id"], to_id=c["to_id"], tech=c["tech"], length_km=c["length_km"],
                capacity_mw=c["capacity_mw"], voltage_kv=c["voltage_kv"], commissioned_at=at,
            ), commit=False, write_audit=False))
        for d in match["decommission"]:
            dropped_before.append(an._snap_line(an._line_row(conn, d["id"])))
            dropped.append(an.decommission_line(conn, d["id"], at, commit=False, write_audit=False))
        an.audit(conn, "apply_connection", sid, {
            "at": at, "kind": match["kind"],
            "created": [an._snap_line(x) for x in created],
            "decommissioned": dropped_before,
        })
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"ok": True, "at": at, "created": created, "decommissioned": dropped, "option": match}
