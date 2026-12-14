"""One entry point that assembles the full picture of the network at an instant:
state (statuses) -> topology analysis (supply, N-1) -> transits (measured or estimated) -> constraints.
Used by the API, the conflict detector and the exports.
"""
from datetime import datetime

from . import analysis, constraints, flows, transits
from .state import network_state
from .timeutil import now as now_fn


def full_state(conn, t: datetime, out=(), critical: bool = True, ignore_events: bool = False, restore=(),
               use_measured: bool = True, tweak=None) -> dict:
    """use_measured=False: estimated transits only, to compare two variants of the same instant (loops.py).
    tweak(state): changes an assumption of the state in memory before the analysis (review.py stress tests:
    capacities, loads, HTA takeover); nothing is written."""
    s = network_state(conn, t, simulate_out=out, ignore_events=ignore_events, restore=restore)
    if tweak:
        tweak(s)
    s["analysis"] = analysis.analyse(s, critical=critical)
    fl = flows.compute_flows(s, t)
    measured = transits.measured(t) if (use_measured and t <= now_fn() and not out and not ignore_events) else {}

    for l in s["lines"]:
        mw = measured.get(l["id"], fl["lines"].get(l["id"]))
        l["flow_mw"] = mw
        l["flow_source"] = "mesure" if l["id"] in measured else ("estime" if mw is not None else None)
        # Keep tenths of a percent through constraints and strategy scoring. Integer rounding
        # here made values near 100% appear overloaded (or safe) before evaluation.
        l["loading_pct"] = round(abs(mw) / l["usable_mw"] * 100, 1) if mw is not None and l["usable_mw"] else None
    for sub in s["substations"]:
        sub["peak_load_mw"] = sub.get("load_mw") or 0
        sub.update(fl["substations"].get(sub["id"], {"load_mw": 0, "served_mw": 0, "gen_mw": 0}))

    s["constraints"] = constraints.build(s, fl)
    k = s["analysis"]["kpis"]
    k["load_mw"] = round(sum(x["load_mw"] for x in s["substations"]), 1)
    k["shed_mw"] = round(sum(max(0, x["load_mw"] - x["served_mw"]) for x in s["substations"]), 1)
    k["overloads"] = sum(1 for c in s["constraints"] if c["type"] == "surcharge")
    k["load_factor"] = fl["load_factor"]
    k["measured_transits"] = bool(measured)
    # alerts (shown in the side panel) = constraints, in the simple {level, message, ids} format
    s["analysis"]["alerts"] = [{"level": c["level"], "message": c["message"], "ids": c["substation_ids"] + c["line_ids"],
                                "type": c["type"]} for c in s["constraints"]]
    return s
