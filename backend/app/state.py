"""Compute the state of every line and substation at a given instant.

Rules:
- before commissioned_at -> 'projet'; after decommissioned_at -> 'deposee'
- t <= now: only historical events count (what really happened)
- t >  now: planned works ('previsionnel') + historical events still running
- 'journalier' works take the line out only between the daily start and end hours
- several overlapping events: defaut > consignee > degrade > annotation
  ('annotation' never changes the status: it only adds a note; 'degrade' keeps the line
  energised but limits its usable capacity to limit_pct %)
- a loop line ("bouclage", lines.normally_open) is 'ouverte' in normal operation: it exists but carries
  nothing and does not count as a path; an event (works, fault) still takes priority

Simulation (what-if), ids given in simulate_out:
- a line id                 -> the line is opened ('simulee')
- "BUS:<substation>"        -> the 90 kV busbar of that substation is opened: all its lines are
                               opened and the substation no longer produces
- "TR:<substation>:<tr id>" -> one transformer is opened: the substation can only deliver the
                               power of its remaining transformers
- "CLOSE:<line id>"         -> a bouclage is closed: it is energised like any line ('en_service',
                               sim_closed = True)
"""
import json
import sqlite3
from datetime import datetime

from .config import settings
from .timeutil import fmt, now as now_fn, parse_ts

IN_SERVICE = {"en_service", "degrade"}          # line energised and usable by the network
NORMAL_OPEN = "ouverte"                          # bouclage open in normal operation (not an outage)
OUT_STATUSES = {"consignee", "defaut", "simulee"}
PRIORITY = {"defaut": 4, "consignee": 3, "degrade": 2, "annotation": 1}


def event_active(ev: dict, t: datetime) -> bool:
    start, end = parse_ts(ev["start_ts"]), parse_ts(ev["end_ts"])
    if not (start <= t < end):
        return False
    if ev["regime"] == "journalier" and start.time() < end.time():
        return start.time() <= t.time() < end.time()
    return True


def event_window_end(ev: dict, t: datetime) -> datetime:
    """Instant after t at which this event stops being active."""
    end = parse_ts(ev["end_ts"])
    start = parse_ts(ev["start_ts"])
    if ev["regime"] == "journalier" and start.time() < end.time():
        return min(end, datetime.combine(t.date(), end.time()))
    return end


def parse_simulation(simulate_out) -> tuple[set, set, set, set]:
    """Split simulation ids into (lines opened, busbars, transformers as (substation, tr) pairs,
    bouclages closed)."""
    lines, buses, trs, closed = set(), set(), set(), set()
    for item in simulate_out:
        if item.startswith("BUS:"):
            buses.add(item[4:])
        elif item.startswith("TR:") and item.count(":") == 2:
            _, sub, tr = item.split(":")
            trs.add((sub, tr))
        elif item.startswith("CLOSE:"):
            closed.add(item[6:])
        else:
            lines.add(item)
    return lines, buses, trs, closed


def _table_exists(conn, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def load_topology(conn: sqlite3.Connection):
    subs = [dict(r) for r in conn.execute("SELECT * FROM substations ORDER BY id")]
    lines = [dict(r) for r in conn.execute("SELECT * FROM lines ORDER BY id")]
    texts: dict = {}
    if _table_exists(conn, "line_constraints"):
        for r in conn.execute("SELECT line_id, text FROM line_constraints ORDER BY line_id, num"):
            texts.setdefault(r[0], []).append(r[1])
    weekly: dict = {}
    if _table_exists(conn, "substation_load_weekly"):
        for r in conn.execute("SELECT substation_id, week, load_mw FROM substation_load_weekly"):
            weekly.setdefault(r[0], {})[r[1]] = r[2]
    by_id = {s["id"]: s for s in subs}
    for s in subs:
        s["transformers"] = json.loads(s["transformers"]) if s.get("transformers") else []
        s["weekly_loads"] = weekly.get(s["id"])
    for line in lines:
        geom = json.loads(line["geometry"]) if line.get("geometry") else None
        if not geom:
            a, b = by_id[line["from_id"]], by_id[line["to_id"]]
            geom = [[a["lat"], a["lon"]], [b["lat"], b["lon"]]]
        line["geometry"] = geom
        line["constraint_texts"] = texts.get(line["id"], [])
        line["normally_open"] = bool(line.get("normally_open"))   # also for a database built before bouclages
    return subs, lines


def _life_status(obj: dict, t: datetime):
    c, d = obj.get("commissioned_at"), obj.get("decommissioned_at")
    if c and t < parse_ts(c):
        return "projet"
    if d and t >= parse_ts(d):
        return "deposee"
    return None


def active_events(conn: sqlite3.Connection, t: datetime, now: datetime, all_events: bool = False) -> dict:
    """{line_id: top-priority active event}; with all_events=True: {line_id: [all active events]}."""
    ts = fmt(t)
    rows = conn.execute(
        "SELECT * FROM line_events WHERE start_ts <= ? AND end_ts > ?", (ts, ts)
    ).fetchall()
    out: dict = {}
    for r in rows:
        ev = dict(r)
        if t <= now and ev["source"] != "historique":
            continue
        if not event_active(ev, t):
            continue
        if all_events:
            out.setdefault(ev["line_id"], []).append(ev)
            continue
        cur = out.get(ev["line_id"])
        if cur is None or PRIORITY.get(ev["status"], 0) > PRIORITY.get(cur["status"], 0):
            out[ev["line_id"]] = ev
    return out


def _event_info(ev: dict) -> dict:
    return {k: ev.get(k) for k in ("status", "cause", "start_ts", "end_ts", "source", "regime", "work_ref", "note", "limit_pct")}


def network_state(conn, t: datetime, simulate_out=(), ignore_events: bool = False, restore=()) -> dict:
    """restore: line ids whose events are ignored (used to find which works cause a risk)."""
    now = now_fn()
    subs, lines = load_topology(conn)
    events = {} if ignore_events else active_events(conn, t, now, all_events=True)
    for lid in restore:
        events.pop(lid, None)
    simulated, buses, trs, closed = parse_simulation(simulate_out)
    a = settings()["analysis"]
    winter = t.month in a["winter_months"]
    week = t.isocalendar()[1]

    for s in subs:
        s["active"] = _life_status(s, t) is None
        s["bus_out"] = s["id"] in buses
        # weekly load (reference dataset: evening peak Q80 of the ISO week, applied all week long) replaces
        # the fixed peak load
        wl = s.pop("weekly_loads")
        s["weekly_load"] = bool(wl)
        if wl:
            s["load_week"] = week if week in wl else min(week, max(wl))
            s["load_mw"] = wl.get(s["load_week"]) or 0
        # load that can be taken over by other equipment if the poste is cut ("reprise", seasonal)
        s["season"] = "hiver" if winter else "ete"
        s["backup_mw"] = s.get("backup_winter_mw") if winter else s.get("backup_summer_mw")
        for tr in s["transformers"]:
            tr["in_service"] = (s["id"], tr["id"]) not in trs and not s["bus_out"]
        if s["transformers"] and any(not tr["in_service"] for tr in s["transformers"]):
            s["transfo_cap_mw"] = round(sum(tr["mva"] for tr in s["transformers"] if tr["in_service"])
                                        * a["transformer_power_factor"], 1)
        else:
            s["transfo_cap_mw"] = None
        sf, su = s.get("source_from"), s.get("source_until")
        s["is_source"] = (
            s["active"]
            and (s["source_mw"] or 0) > 0
            and not (sf and t < parse_ts(sf))
            and not (su and t >= parse_ts(su))
            and not s["bus_out"]
        )
    # opening a busbar opens every line connected to it
    simulated |= {l["id"] for l in lines if l["from_id"] in buses or l["to_id"] in buses}
    active_ids = {s["id"] for s in subs if s["active"]}

    for line in lines:
        life = _life_status(line, t)
        evs = sorted(events.get(line["id"], []), key=lambda e: -PRIORITY.get(e["status"], 0))
        top = evs[0] if evs else None
        status = "en_service"
        if life:
            status = life
        elif line["from_id"] not in active_ids or line["to_id"] not in active_ids:
            status = "projet"
        elif top and top["status"] != "annotation":
            status = top["status"]
        elif line["normally_open"] and line["id"] not in closed:
            status = NORMAL_OPEN
        elif line["id"] in simulated:
            status = "simulee"
        if status in IN_SERVICE and line["id"] in simulated:   # also opens a degraded line
            status = "simulee"
        line["status"] = status
        line["sim_closed"] = line["normally_open"] and line["id"] in closed and status in IN_SERVICE
        line["event"] = _event_info(top) if top and not life else None
        line["notes"] = [e["note"] or e["cause"] for e in evs if not life and (e.get("note") or e["status"] == "annotation")]
        limits = [e["limit_pct"] for e in evs if e["status"] == "degrade" and e.get("limit_pct")]
        line["limit_pct"] = min(limits) if status == "degrade" and limits else (100 if status in IN_SERVICE else 0)
        line["usable_mw"] = round((line["capacity_mw"] or 0) * line["limit_pct"] / 100, 1)

    return {"at": fmt(t), "now": fmt(now), "is_forecast": t > now, "substations": subs, "lines": lines}
