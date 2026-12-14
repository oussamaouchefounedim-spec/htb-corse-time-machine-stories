"""Loop-closing suggestions ("bouclages"): decision support only, the operator always decides.

A bouclage is a line kept open in normal operation (lines.normally_open). Closing it meshes the network:
one more path for the postes around it, and the flows spread differently. EDF's workbook lists none, so
the bouclages are a dataset created by the team (config reference.bouclages, data/network/lines.json).

At an instant t (on top of the user's current simulation), each open bouclage is tried when:
- the network has a problem a new path can relieve: poste cut, load shed, overload or high load;
- or the local production reaches the closing threshold of that bouclage (close_above_mw).
The bouclage is closed in a simulation (nothing is written), and kept when it relieves a problem (or the
production rule applies) without creating any new critical constraint. Most useful first.
Transits are the DC estimate on both sides, so that the comparison is like for like.
"""
from datetime import datetime

from .config import settings
from .service import full_state

PROBLEMS = ("non_alimente", "delestage", "surcharge", "charge_elevee")
MIN_GAIN_PCT = 5      # a loading drop below this is not worth a manoeuvre
WORSE_PCT = 2         # a heavily loaded line that gains this much is shown "à surveiller"


def _summary(st: dict) -> dict:
    postes = [s for s in st["substations"] if s["kind"] == "poste" and s["active"]]
    return {
        "cut": {s["id"] for s in postes if s.get("security") == "non_alimente"},
        "secure": {s["id"] for s in postes if s.get("security") == "securise"},
        "shed": st["analysis"]["kpis"]["shed_mw"],
        "loading": {l["id"]: l["loading_pct"] for l in st["lines"] if l.get("loading_pct") is not None},
        "critical": {c["id"]: c for c in st["constraints"] if c["level"] == "critique"},
        "notable": {c["id"]: c["message"] for c in st["constraints"] if c["level"] in ("critique", "alerte")},
    }


def _new_critical(b0: dict, b1: dict) -> list:
    """Critical constraints on equipment that had none before (a cut poste that becomes N-1 fragile,
    still 'critique' when its backup is partial, is an improvement, not a new problem)."""
    seen = {o for c in b0["critical"].values() for o in c["substation_ids"] + c["line_ids"]}
    return [c for cid, c in b1["critical"].items() if cid not in b0["critical"] and cid.split(":", 1)[1] not in seen]


def worsened(b0: dict, b1: dict, names: dict, high: float) -> list:
    """Lines already heavily loaded that the closure loads even more (shown to the operator, not blocking)."""
    return [f"{names[lid]} : {before} % → {after} %" for lid, before in b0["loading"].items()
            if before >= high and (after := b1["loading"].get(lid)) is not None and after >= before + WORSE_PCT]


def local_production(st: dict) -> float:
    """MW produced on the island (imports through interconnections excluded)."""
    return round(sum(s.get("gen_mw") or 0 for s in st["substations"] if s["kind"] != "interconnexion"), 1)


def suggest(conn, t: datetime, out=()) -> dict:
    out = list(out)
    base = full_state(conn, t, out, critical=False, use_measured=False)
    problems = [c for c in base["constraints"] if c["type"] in PROBLEMS]
    production = local_production(base)
    result = {"at": base["at"], "production_mw": production, "problems": len(problems), "suggestions": []}
    bouclages = [l for l in base["lines"] if l["status"] == "ouverte"]
    if not bouclages:
        return result

    b0 = _summary(base)
    high = settings()["analysis"]["high_load_pct"]
    names = {x["id"]: x["name"] for x in base["lines"] + base["substations"]}
    scored = []
    for bc in bouclages:
        threshold = bc.get("close_above_mw")
        high_prod = threshold is not None and production >= threshold
        if not problems and not high_prod:
            continue
        action = f"CLOSE:{bc['id']}"
        st = full_state(conn, t, out + [action], critical=False, use_measured=False)
        b1 = _summary(st)
        if _new_critical(b0, b1):
            continue                                   # would create a new critical problem

        effects = []
        fed = sorted(b0["cut"] - b1["cut"])
        if fed:
            effects.append(f"{', '.join(names[i] for i in fed)} de nouveau alimenté(s)")
        shed_gain = round(b0["shed"] - b1["shed"], 1)
        if shed_gain >= 0.5:
            effects.append(f"puissance non desservie : {b0['shed']:.0f} → {b1['shed']:.0f} MW")
        relieved = []
        for lid, before in b0["loading"].items():
            after = b1["loading"].get(lid)
            if before >= high and after is not None and after <= before - MIN_GAIN_PCT:
                relieved.append(before - after)
                effects.append(f"{names[lid]} : {before} % → {after} %")
        if high_prod:
            effects.append(f"production locale {production:.0f} MW ≥ seuil de fermeture {threshold:.0f} MW")
        if not (fed or shed_gain >= 0.5 or relieved or high_prod):
            continue
        secured = sorted(b1["secure"] - b0["secure"])
        if secured:
            effects.append(f"N-1 retrouvé pour {', '.join(names[i] for i in secured)}")
        watch = [m for cid, m in b1["notable"].items() if cid not in b0["notable"]] + worsened(b0, b1, names, high)
        scored.append(((len(fed), shed_gain, len(relieved), sum(relieved), high_prod, len(secured)),
                       {"line_id": bc["id"], "name": bc["name"], "action": action,
                        "close_above_mw": threshold, "effects": effects, "watch": watch}))

    result["suggestions"] = [s for _, s in sorted(scored, key=lambda x: x[0], reverse=True)]
    return result
