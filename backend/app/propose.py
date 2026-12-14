"""Propose a strategy for the Simulation tab: manoeuvres that improve the network at an instant.

Read only, like loops.suggest: a search over the manoeuvres an operator can make, evaluated with full_state.
Nothing is written, and no line or poste is ever created (that would change the reference network).

Graph search candidates, on top of the current simulation `out`:
- closing open bouclages (`CLOSE:<id>`), alone or by 2 or 3;
- when postes are cut: closing again a line, busbar or transformer opened in the simulation (removing it
  from `out`), alone or with closed bouclages.

Optional AI step (`ai=True`, see ai.py): the AI proposes up to a few strategies made of allowed manoeuvres
(the same ones, plus opening a line in service). Each one is simulated here with exactly the same rules as the
graph candidates; the AI never decides. The best verified strategy wins (AI on a tie, graph otherwise).

A candidate is kept when it creates no critical constraint on equipment that had none (loops._new_critical)
and when it solves something:
- it is strictly better on the first keys of scenarios.RANK_KEYS (postes cut, HTA deficit, MW not served,
  overloads), or
- with those keys unchanged, it relieves a heavily loaded line (charge_elevee: a line at or above
  high_load_pct drops by MIN_GAIN_PCT points, no line reaches the threshold), or
- it closes one bouclage whose production threshold (close_above_mw) is reached, with nothing worse.
N-1 (last key) only breaks ties: closing a bouclage always adds paths, so "more N-1" alone would propose to
close every bouclage, which an operator keeps open in normal operation.

Best = lowest main keys, then fewest manoeuvres, more lines relieved, fewer postes without N-1, lower
maximum loading, then actions in alphabetical order: a documented tie-break, never an invented "best".
"""
from datetime import datetime
from itertools import combinations

from . import ai as ai_step
from . import loops
from .config import settings
from .scenarios import RANK_KEYS, _public, summary
from .service import full_state

PROBLEMS = ("non_alimente", "n1", "delestage", "surcharge", "charge_elevee")
ACTIONABLE = ("non_alimente", "delestage", "surcharge", "charge_elevee")   # N-1 alone never justifies a manoeuvre
MAIN_KEYS = RANK_KEYS[:4]     # postes cut, HTA deficit, MW not served, overloads
MAX_CLOSE = 3                 # bouclages closed together at most
MAX_EVAL = 80                 # candidates evaluated at most (the simplest first)
NAME = "Proposition graphe"
NAME_AI = "Proposition IA"


def _main(sm: dict) -> tuple:
    return tuple(sm[k] for k in MAIN_KEYS)


def _relief(b0: dict, b1: dict, names: dict, high: float) -> tuple[list, bool]:
    """Heavily loaded lines relieved by at least MIN_GAIN_PCT points, and whether a line newly reaches `high`."""
    relieved = [f"Soulage {names.get(lid, lid)} : {before} % → {after} %" for lid, before in b0["loading"].items()
                if before >= high and (after := b1["loading"].get(lid)) is not None and after <= before - loops.MIN_GAIN_PCT]
    newly_high = any(after >= high and b0["loading"].get(lid, 0) < high for lid, after in b1["loading"].items())
    return relieved, newly_high


def _reasons(ctx: dict, s1: dict, add: list, rem: list, relieved: list, rule: list) -> list:
    s0, names = ctx["s0"], ctx["names"]
    out = [ai_step.change_label(a, names) for a in add]
    out += [ai_step.undo_label(r, names) for r in rem]
    restored = sorted(s0["_cut"] - s1["_cut"])
    if restored:
        out.append("Réalimente " + ", ".join(names.get(i, i) for i in restored))
    for key, label, unit in (("hta_deficit_mw", "Déficit de reprise HTA", " MW"), ("shed_mw", "Puissance non desservie", " MW"),
                             ("overloads", "Surcharges", ""), ("postes_n1_fragiles", "Postes en N-1 non garanti", ""),
                             ("max_loading_pct", "Ligne la plus chargée", " %")):
        if s1[key] != s0[key] and s0[key] is not None and s1[key] is not None:
            out.append(f"{label} : {s0[key]}{unit} → {s1[key]}{unit}")
    out += relieved
    out += [f"Production locale {ctx['production']} MW ≥ seuil de fermeture {l['close_above_mw']:.0f} MW de {l['name']}" for l in rule]
    return out


def context(conn, t: datetime, out_current=()) -> dict:
    """Reference state at t with the current simulation, and what the candidates are compared with."""
    out0 = list(dict.fromkeys(out_current))
    return context_of(full_state(conn, t, out0, critical=False, use_measured=False), t, out0)


def context_of(base: dict, t: datetime, out0=()) -> dict:
    """Same as context() from a state already computed (full_state, critical=False, use_measured=False)."""
    out0 = list(out0)
    s0 = summary(base)
    production = loops.local_production(base)
    return {
        "t": t, "out0": out0, "base": base, "s0": s0, "b0": loops._summary(base), "m0": _main(s0),
        "high": settings()["analysis"]["high_load_pct"],
        "names": {x["id"]: x["name"] for x in base["lines"] + base["substations"]},
        "problems": [c["message"] for c in base["constraints"] if c["type"] in PROBLEMS],
        "actionable": any(c["type"] in ACTIONABLE for c in base["constraints"]),
        "production": production,
        "bouclages": sorted(l["id"] for l in base["lines"] if l["status"] == "ouverte"),
        # production rule of a bouclage reached (close_above_mw): worth closing it even when nothing else is wrong
        "threshold": any(l["status"] == "ouverte" and l.get("close_above_mw") is not None
                         and production >= l["close_above_mw"] for l in base["lines"]),
    }


def evaluate(conn, ctx: dict, add: list, rem: list) -> dict:
    """Simulate `out0 - rem + add` and apply the acceptance rules. `add` holds "CLOSE:<bouclage>" or line ids to open."""
    out = [x for x in ctx["out0"] if x not in rem] + [a for a in add if a not in ctx["out0"]]
    return judge(ctx, full_state(conn, ctx["t"], out, critical=False, use_measured=False), add, rem)


def judge(ctx: dict, st: dict, add: list, rem: list) -> dict:
    """Acceptance rules of a candidate whose state `st` is already computed (same instant as ctx)."""
    out = [x for x in ctx["out0"] if x not in rem] + [a for a in add if a not in ctx["out0"]]
    b1 = loops._summary(st)
    new_critical = loops._new_critical(ctx["b0"], b1)
    s1 = summary(st)
    res = {"out": out, "add": add, "rem": rem, "s1": s1, "ok": False}
    if new_critical:
        return {**res, "why": "crée une contrainte critique : " + " ; ".join(c["message"] for c in new_critical[:2])}
    m1, m0 = _main(s1), ctx["m0"]
    relieved, newly_high = _relief(ctx["b0"], b1, ctx["names"], ctx["high"])
    closes = [a[6:] for a in add if a.startswith("CLOSE:")]
    rule = [l for l in ctx["base"]["lines"] if l["id"] in closes and l.get("close_above_mw") is not None
            and ctx["production"] >= l["close_above_mw"]] if len(add) == 1 and closes and not rem else []
    same = m1 == m0
    if not (m1 < m0 or (same and relieved and not newly_high)
            or (same and rule and s1["postes_n1_fragiles"] <= ctx["s0"]["postes_n1_fragiles"])):
        return {**res, "why": "moins bon que l'état actuel" if m1 > m0 else "n'améliore pas l'état"}
    key = (m1, len(add) + len(rem), -len(relieved), s1["postes_n1_fragiles"], s1["max_loading_pct"] or 0, sorted(add + rem))
    return {**res, "ok": True, "key": key, "relieved": relieved, "rule": rule}


def _graph_search(conn, ctx: dict) -> tuple[dict | None, int]:
    opened = [x for x in ctx["out0"] if not x.startswith("CLOSE:")] if ctx["s0"]["postes_non_alimentes"] else []
    candidates = [(list(c), [r] if r else []) for r in [None, *opened]
                  for k in range(0 if r else 1, MAX_CLOSE + 1) for c in combinations(ctx["bouclages"], k)]
    candidates.sort(key=lambda c: len(c[0]) + len(c[1]))
    best, evaluated = None, 0
    for combo, rem in candidates[:MAX_EVAL]:
        ev = evaluate(conn, ctx, [f"CLOSE:{i}" for i in combo], rem)
        evaluated += 1
        if ev["ok"] and (best is None or ev["key"] < best["key"]):
            best = ev
    return best, evaluated


def _ai_step(conn, ctx: dict) -> tuple[dict | None, dict]:
    """Ask the AI, then verify each of its strategies with the simulator."""
    report = {"requested": True, "used": False, "model": ai_step.model(), "analysis": "", "strategies": [], "error": None}
    if not ai_step.enabled():
        report["error"] = "IA non configurée (variable d'environnement OPENROUTER_API_KEY ou OPENAI_API_KEY absente)."
        return None, report
    if not ctx["actionable"] and not ctx["threshold"]:                 # nothing the rules could accept: no paid call
        report["error"] = ("Rien que l'IA puisse améliorer à cette date (ni poste coupé, ni délestage, ni ligne surchargée "
                           "ou très chargée, ni seuil de production atteint) : elle n'a pas été sollicitée.")
        return None, report
    try:
        answer = ai_step.suggest(ctx)
    except ai_step.AiError as e:
        report["error"] = str(e)
        return None, report
    report.update(used=True, analysis=answer["analysis"])
    best = None
    for s in answer["strategies"]:
        add, rem = ai_step.to_simulation(s["actions"], ctx)
        item = {"actions": s["actions"], "labels": [ai_step.label(a, ctx) for a in s["actions"]], "rationale": s["rationale"]}
        if not add and not rem:
            report["strategies"].append({**item, "accepted": False, "verdict": "aucune manœuvre utilisable", "after": None})
            continue
        ev = evaluate(conn, ctx, add, rem)
        item.update(accepted=ev["ok"], verdict="vérifiée par le simulateur" if ev["ok"] else ev["why"], after=_public(ev["s1"]))
        report["strategies"].append(item)
        if ev["ok"] and (best is None or ev["key"] < best["key"]):
            best = {**ev, "rationale": s["rationale"]}
    return best, report


def _graph_report(ctx: dict, best: dict | None, chosen: bool, why: str) -> dict:
    """What the graph search found on its own (`chosen`: it is also the proposal kept)."""
    if best is None:
        return {"ok": False, "chosen": False, "out": ctx["out0"], "after": None,
                "reasons": [f"Pas de proposition : {why}."]}
    return {"ok": True, "chosen": chosen, "out": best["out"], "after": _public(best["s1"]),
            "reasons": _reasons(ctx, best["s1"], best["add"], best["rem"], best["relieved"], best["rule"])}


def propose(conn, t: datetime, out_current=(), ai: bool = False) -> dict:
    ctx = context(conn, t, out_current)
    graph_best, evaluated = _graph_search(conn, ctx)
    best, source, report = graph_best, "graphe", None
    if ai:
        best_ai, report = _ai_step(conn, ctx)
        evaluated += sum(1 for s in report["strategies"] if s["after"] is not None)
        if best_ai and (best is None or best_ai["key"] <= best["key"]):
            best, source = best_ai, "ia"

    s0 = ctx["s0"]
    why = ("aucun problème à résoudre à cette date" if not ctx["problems"]
           else "aucune manœuvre disponible (fermer un bouclage, refermer un ouvrage simulé) n'améliore l'état")
    result = {"at": ctx["base"]["at"], "name": NAME_AI if source == "ia" else NAME, "source": source,
              "problems": ctx["problems"], "evaluated": evaluated, "before": _public(s0), "ai": report,
              # With the AI, the graph search result is also returned, to be shown side by side even when the AI wins.
              "graph": _graph_report(ctx, graph_best, source == "graphe", why) if ai else None}
    if best is None:
        return {**result, "ok": False, "out": ctx["out0"], "actions": [], "removed": [], "after": None,
                "rationale": None, "reasons": [f"Pas de proposition : {why}."]}
    return {**result, "ok": True, "out": best["out"], "actions": best["add"], "removed": best["rem"],
            "after": _public(best["s1"]), "rationale": best.get("rationale"),
            "reasons": _reasons(ctx, best["s1"], best["add"], best["rem"], best["relieved"], best["rule"])}
