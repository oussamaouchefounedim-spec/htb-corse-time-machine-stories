"""Several simulation scenarios at the same instant, compared side by side.

A scenario = a name + a list of simulated changes (the `out` ids of /api/state: line id, "BUS:<substation>",
"TR:<substation>:<transformer>", "CLOSE:<line>"). Every scenario is computed at the same instant t, on top
of the network of that instant (history or planned works), and compared with the reference = the same
instant without any simulation. Nothing is written in the database.

Transits are the DC estimate for the reference and for every scenario, so that the comparison is like for
like (measured transits only exist for the real network, not for a simulated one).

The ranking is decision support: postes cut first, then MW not taken over by HTA, then MW not served,
then overloads, then postes left without N-1. The operator confirms the scenario retained (in the browser).
"""
from datetime import datetime

from .service import full_state

# lower is better, compared in this order (lexicographic)
RANK_KEYS = ("postes_non_alimentes", "hta_deficit_mw", "shed_mw", "overloads", "postes_n1_fragiles")
FLOW_MIN_MW = 1.0     # smaller transit changes are not listed
FLOW_TOP = 6          # lines listed per scenario


def flow_changes(before: dict, after: dict, top: int = FLOW_TOP, min_mw: float = FLOW_MIN_MW) -> list:
    """Lines whose transit changes most between two states (magnitudes in MW; a line out of service carries 0),
    largest change first."""
    prev = {l["id"]: l for l in before["lines"]}
    out = []
    for l in after["lines"]:
        b = prev.get(l["id"])
        if not b:
            continue
        mw0, mw1 = abs(b.get("flow_mw") or 0), abs(l.get("flow_mw") or 0)
        if abs(mw1 - mw0) >= min_mw:
            out.append({"line_id": l["id"], "name": l["name"], "before_mw": round(mw0, 1), "after_mw": round(mw1, 1),
                        "delta_mw": round(mw1 - mw0, 1), "before_pct": b.get("loading_pct"), "after_pct": l.get("loading_pct"),
                        "status": l["status"]})
    out.sort(key=lambda x: -abs(x["delta_mw"]))
    return out[:top]


def summary(st: dict) -> dict:
    """Figures and lists that tell scenarios apart."""
    k = st["analysis"]["kpis"]
    subs = [s for s in st["substations"] if s["active"] and s["kind"] != "interconnexion"]
    loading = [l["loading_pct"] for l in st["lines"] if l.get("loading_pct") is not None]
    hta = [c for c in st["constraints"] if c["type"] == "secours"]
    return {
        "robustesse": k["robustesse"],
        "postes_non_alimentes": k["postes_non_alimentes"],
        "postes_n1_fragiles": sum(1 for s in subs if s["security"] == "n1_fragile"),
        "load_mw": k["load_mw"],
        "shed_mw": k["shed_mw"],
        "hta_deficit_mw": round(sum(c["values"].get("deficit_mw") or 0 for c in hta), 1),
        "overloads": k["overloads"],
        "max_loading_pct": max(loading) if loading else None,
        "critical_constraints": sum(1 for c in st["constraints"] if c["level"] == "critique"),
        "_cut": {s["id"] for s in subs if s["security"] == "non_alimente"},
        "_fragile": {s["id"] for s in subs if s["security"] == "n1_fragile"},
        "_constraints": {c["id"]: c["message"] for c in st["constraints"] if c["level"] in ("critique", "alerte")},
    }


def _public(sm: dict) -> dict:
    return {k: v for k, v in sm.items() if not k.startswith("_")}


def compare(conn, t: datetime, scenarios: list) -> dict:
    """scenarios = [{"id", "name", "out": [...]}]. Returns the reference and, for each scenario, its figures,
    the difference with the reference and what changes (postes cut / restored, new constraints)."""
    base = full_state(conn, t, [], use_measured=False)
    b0 = summary(base)
    names = {x["id"]: x["name"] for x in base["lines"] + base["substations"]}
    result = {"at": base["at"], "is_forecast": base["is_forecast"], "reference": _public(b0), "scenarios": [], "best_id": None}
    ranked = []
    for sc in scenarios:
        st = full_state(conn, t, list(sc["out"]), use_measured=False)
        b1 = summary(st)
        delta = {k: round(v - b0[k], 1) for k, v in _public(b1).items()
                 if isinstance(v, (int, float)) and isinstance(b0.get(k), (int, float))}
        ranked.append((tuple(b1[k] for k in RANK_KEYS), sc["id"]))
        result["scenarios"].append({
            "id": sc["id"], "name": sc["name"], "out": list(sc["out"]),
            "summary": _public(b1), "delta": delta,
            "new_cut": [names[i] for i in sorted(b1["_cut"] - b0["_cut"])],
            "restored": [names[i] for i in sorted(b0["_cut"] - b1["_cut"])],
            "new_fragile": [names[i] for i in sorted(b1["_fragile"] - b0["_fragile"])],
            "new_constraints": [m for cid, m in b1["_constraints"].items() if cid not in b0["_constraints"]],
            "flow_changes": flow_changes(base, st),
        })
    if ranked:
        ranked.sort()
        # a best scenario only if it is strictly better than the others (no tie at the top)
        if len(ranked) == 1 or ranked[0][0] < ranked[1][0]:
            result["best_id"] = ranked[0][1]
    return result
