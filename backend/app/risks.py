"""Planned-outage conflict detector and rescheduling assistant.

For every instant where the set of planned works changes, compare the network WITH the works
against the same network WITHOUT any works (the 'baseline'). Any substation that loses security
(securise -> n1_fragile, or anything -> non_alimente) or the loss of all interconnections is a risk.
Consecutive instants with the same risk are merged into one window.
"""
from datetime import datetime, timedelta

from .config import settings
from .service import full_state
from .state import active_events, event_window_end
from .timeutil import fmt, now as now_fn, parse_ts

LEVEL = {"non_alimente": 0, "n1_fragile": 1, "securise": 2}


def _candidates(works, now: datetime, window=None):
    pts = set()
    for w in works:
        s, e = parse_ts(w["start_ts"]), parse_ts(w["end_ts"])
        if w["regime"] == "journalier" and s.time() < e.time():
            d = s.date()
            while d <= e.date():
                p = datetime.combine(d, s.time())
                if s <= p < e:
                    pts.add(p)
                d += timedelta(days=1)
        else:
            pts.add(s)
    pts = {p if p > now else now + timedelta(minutes=1) for p in pts}
    if window:
        pts = {p for p in pts if window[0] <= p < window[1]}
    return sorted(pts)


WORK_STATUSES = ("consignee", "defaut", "degrade")   # annotations are not works


def _issues(state, base_state):
    """What the works make worse compared with the same instant without any works."""
    over = settings()["analysis"]["overload_pct"]
    base = {s["id"]: s["security"] for s in base_state["substations"]}
    issues = []
    for s in state["substations"]:
        before, after = base.get(s["id"]), s.get("security")
        if before and after and LEVEL[after] < LEVEL[before]:
            issues.append({"type": "poste", "id": s["id"], "name": s["name"], "before": before, "after": after})
    base_lines = {l["id"]: l for l in base_state["lines"]}
    for l in state["lines"]:
        pct, pct0 = l.get("loading_pct"), base_lines[l["id"]].get("loading_pct")
        if pct is not None and pct >= over and (pct0 is None or pct0 < over):
            issues.append({"type": "surcharge", "id": l["id"], "name": l["name"],
                           "before": f"{pct0 if pct0 is not None else 0} %", "after": f"{pct} %"})
    k, k0 = state["analysis"]["kpis"], base_state["analysis"]["kpis"]
    if k["import_mw"] == 0 and k0["import_mw"] > 0:
        issues.append({"type": "import", "id": "IMPORT", "name": "Interconnexions",
                       "before": f"{k0['import_mw']:.0f} MW", "after": "0 MW"})
    return issues


def _advice(severity, issues, works):
    refs = ", ".join(w["work_ref"] for w in works)
    if any(i["type"] == "import" for i in issues):
        return ("Corse sans interconnexion pendant le chantier : vérifier la marge de production locale "
                "ou décaler le chantier hors de la période de travaux sur les interconnexions.")
    if len(works) >= 2:
        return f"Chevauchement de {refs} : décaler l'un des chantiers (bouton « Proposer un décalage »)."
    if all(i["type"] == "surcharge" for i in issues):
        return (f"Report de charge pendant {refs} : {', '.join(i['name'] for i in issues)} dépasse sa capacité. "
                "Programmer le chantier en heures creuses ou hors saison de pointe.")
    names = ", ".join(i["name"] for i in issues if i["type"] == "poste") or ", ".join(i["name"] for i in issues)
    if severity == "critique":
        return (f"{names} est alimenté en antenne : réaliser {refs} en heure creuse, prévoir un groupe "
                "électrogène mobile ou un plan de reprise de charge.")
    return f"{names} passe en N-1 non garanti pendant {refs} : éviter les périodes de pointe et les épisodes orageux."


def scan(conn, window=None, only_work=None):
    now = now_fn()
    works = [dict(r) for r in conn.execute(
        "SELECT * FROM line_events WHERE source='previsionnel' AND end_ts > ? AND status IN (?, ?, ?) ORDER BY start_ts",
        (fmt(now), *WORK_STATUSES))]
    line_names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM lines")}

    hits = []
    for p in _candidates(works, now, window):
        st = full_state(conn, p, critical=False)
        base = full_state(conn, p, critical=False, ignore_events=True)
        issues = _issues(st, base)
        if not issues:
            continue
        evs = [e for e in active_events(conn, p, now).values()
               if e["source"] == "previsionnel" and e["status"] in WORK_STATUSES]
        if not evs:
            continue
        # Keep only the works whose cancellation would reduce the risk (drops long background works).
        if len(evs) > 1:
            current = {(i["id"], i["after"]) for i in issues}
            responsible = []
            for e in evs:
                alt = full_state(conn, p, critical=False, restore={e["line_id"]})
                alt_issues = {(i["id"], i["after"]) for i in _issues(alt, base)}
                if alt_issues != current:
                    responsible.append(e)
            evs = responsible or evs
        until = min(event_window_end(e, p) for e in evs)
        sig = (tuple(sorted((i["id"], i["after"]) for i in issues)), tuple(sorted(e["work_ref"] for e in evs)))
        hits.append((p, until, sig, issues, evs))

    windows = []
    for p, until, sig, issues, evs in hits:
        last = windows[-1] if windows else None
        if last and last["_sig"] == sig and p <= last["_until"] + timedelta(days=1):
            last["_until"] = max(last["_until"], until)
            continue
        windows.append({
            "_sig": sig, "_start": p, "_until": until, "issues": issues,
            "works": [{
                "work_ref": e["work_ref"], "line_id": e["line_id"], "line_name": line_names.get(e["line_id"], e["line_id"]),
                "cause": e["cause"], "start_ts": e["start_ts"], "end_ts": e["end_ts"], "regime": e["regime"],
            } for e in sorted(evs, key=lambda e: e["work_ref"] or "")],
        })

    result = []
    for w in windows:
        severity = "critique" if any(i["after"] == "non_alimente" for i in w["issues"]) else "alerte"
        if only_work and only_work not in {x["work_ref"] for x in w["works"]}:
            continue
        result.append({
            "start": fmt(w["_start"]), "end": fmt(w["_until"]), "severity": severity,
            "issues": w["issues"], "works": w["works"],
            "advice": _advice(severity, w["issues"], w["works"]),
        })
    return result


def suggest_shift(conn, work_ref: str, max_days: int | None = None, wanted: int = 3):
    """Try moving a planned work by +/- N days and keep the closest dates that remove its conflicts."""
    max_days = max_days or settings()["risks"]["max_shift_days"]
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM line_events WHERE source='previsionnel' AND work_ref = ?", (work_ref,))]
    if not rows:
        return None
    now = now_fn()
    start = min(parse_ts(r["start_ts"]) for r in rows)
    end = max(parse_ts(r["end_ts"]) for r in rows)
    current = scan(conn, window=(start - timedelta(minutes=1), end), only_work=work_ref)

    old_isolation = conn.isolation_level
    conn.isolation_level = None  # manual transaction control for the dry-run
    found = []
    try:
        for d in sorted(range(-max_days, max_days + 1), key=lambda x: (abs(x), x < 0)):
            if d == 0:
                continue
            delta = timedelta(days=d)
            if start + delta <= now:
                continue
            conn.execute("SAVEPOINT dry_run")
            try:
                for r in rows:
                    conn.execute("UPDATE line_events SET start_ts=?, end_ts=? WHERE id=?",
                                 (fmt(parse_ts(r["start_ts"]) + delta), fmt(parse_ts(r["end_ts"]) + delta), r["id"]))
                conflicts = scan(conn, window=(start + delta - timedelta(minutes=1), end + delta), only_work=work_ref)
            finally:
                conn.execute("ROLLBACK TO dry_run")
                conn.execute("RELEASE dry_run")
            if not conflicts:
                found.append({"shift_days": d, "start": fmt(start + delta), "end": fmt(end + delta)})
                if len(found) >= wanted:
                    break
    finally:
        conn.isolation_level = old_isolation
    return {"work_ref": work_ref, "start": fmt(start), "end": fmt(end),
            "current_conflicts": len(current), "suggestions": found}
