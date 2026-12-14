"""« Prévision et optimisation du réseau » (Simulation tab): week by week over a period of at most one year, the
reference network (works and commissionings already programmed) and the best tested configuration of bouclages.

Decision support for planning: not real time, no control of the real network, no production command. Nothing is
written: the reference network, the planning and the saved strategies never change (the browser only shows a
configuration on the Simulation map).

For each ISO week (clipped to the period):
- instants evaluated: the daily peak of every day (hour of the highest analysis.hour_profile) and every instant
  where the network changes inside the week: start and end of works (for 'journalier' works, each daily start and
  end), commissioning / decommissioning of lines and postes, start / end of a production. Demand = what full_state
  applies at that instant: weekly Q80 peak of the reference dataset (applied all week long), hour x month profile
  of the demo dataset. No hourly measurement is invented. Identical network and demand = one evaluation.
- reference = the network of the instant, no simulation. The week needs a change when an instant has a problem a
  manoeuvre can relieve (propose.ACTIONABLE: poste cut, load shed, overload, heavy load) or reaches the production
  threshold of a bouclage. Constraints (N-1 included) are listed as risks of the week from the first computation.
- variants = closing 1 to propose.MAX_CLOSE bouclages open at some instant of the week (the graph candidates of
  propose.py), at most MAX_VARIANTS, plus "no change". A variant never cancels a fault or a work and never creates
  equipment (only CLOSE:<bouclage>).
- a variant is valid when, at EVERY instant evaluated, it creates no new critical constraint and is not worse on
  the main keys (propose.judge), and when it improves the state at one instant at least (propose rules). An
  improvement at the peak never compensates a new critical constraint elsewhere in the week.
- ranking of the valid variants, with the criteria of propose.py: worst value of the week for postes cut, HTA
  deficit, MW not served and overloads, then their sum over the instants, then fewest changes compared with the
  previous week, then fewest manoeuvres, then N-1 fragile postes (N-1 alone never justifies one more manoeuvre:
  closing a bouclage always adds paths), then the highest loading. Shown as the « meilleure configuration
  testée », not a global optimum.
Transits: DC estimate for the reference and every variant (same instants, same demand, same method).
"""
import time
from datetime import datetime, timedelta
from itertools import combinations

from . import ai as ai_step
from . import propose
from .config import settings
from .flows import load_factor
from .scenarios import RANK_KEYS, _public
from .service import full_state
from .state import load_topology, network_state
from .timeutil import fmt, parse_ts

MAX_DAYS = 366            # one year at most
MAX_VARIANTS = 12         # configurations tested per week, besides "no change" (the simplest first)
MAX_RISKS = 30            # risk lines listed per week
MAIN = RANK_KEYS[:4]      # postes cut, HTA deficit, MW not served, overloads (N-1 only breaks ties, as in propose.py)
STATUS = {"ok": "Aucun changement nécessaire", "change": "Changement recommandé", "none": "Aucune amélioration trouvée"}
DAYS = ("lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche")


def peak_hour() -> int:
    hp = settings()["analysis"]["hour_profile"]
    return max(range(len(hp)), key=lambda h: hp[h])


def human(t: datetime) -> str:
    return f"{DAYS[t.weekday()]} {t:%d/%m/%Y %H:%M}"


def _change_instants(conn, subs: list, lines: list, w0: datetime, w1: datetime) -> set:
    """Instants of [w0, w1) where the network may change: works (daily windows too), commissionings, productions."""
    pts = set()
    for s_ts, e_ts, regime in conn.execute(
            "SELECT start_ts, end_ts, regime FROM line_events WHERE status != 'annotation' AND start_ts < ? AND end_ts > ?",
            (fmt(w1), fmt(w0))):
        s, e = parse_ts(s_ts), parse_ts(e_ts)
        pts |= {s, e}
        if regime == "journalier" and s.time() < e.time():
            d = max(s.date(), w0.date())
            while d <= min(e.date(), w1.date()):
                for hm in (s.time(), e.time()):
                    p = datetime.combine(d, hm)
                    if s <= p <= e:
                        pts.add(p)
                d += timedelta(days=1)
    for obj, keys in [(x, ("commissioned_at", "decommissioned_at", "source_from", "source_until")) for x in subs] + \
                     [(x, ("commissioned_at", "decommissioned_at")) for x in lines]:
        for k in keys:
            if obj.get(k):
                pts.add(parse_ts(obj[k]))
    return {p for p in pts if w0 <= p < w1}


def _signature(conn, t: datetime) -> tuple:
    """Everything full_state depends on at t: two instants with the same signature give the same result."""
    st = network_state(conn, t)
    a = settings()["analysis"]
    return (round(load_factor(t), 6), a["hour_profile"][t.hour],
            tuple((l["id"], l["status"], l["usable_mw"]) for l in st["lines"]),
            tuple((s["id"], s["active"], s["is_source"], s.get("load_mw"), s.get("backup_mw"), s.get("transfo_cap_mw"))
                  for s in st["substations"]))


def _worst_key(sm: dict) -> tuple:
    return tuple(sm[k] for k in RANK_KEYS) + (sm["max_loading_pct"] or 0,)


class _Evaluator:
    """Caches the reference context and the variant judgements per (signature, configuration)."""

    def __init__(self, conn):
        self.conn = conn
        self.refs: dict = {}
        self.judged: dict = {}
        self.evaluations = 0

    def ref(self, sig, t: datetime) -> dict:
        if sig not in self.refs:
            self.evaluations += 1
            self.refs[sig] = propose.context_of(full_state(self.conn, t, [], critical=False, use_measured=False), t, [])
        return self.refs[sig]

    def judge(self, sig, t: datetime, add: tuple) -> dict:
        key = (sig, add)
        if key not in self.judged:
            self.evaluations += 1
            ctx = self.refs[sig]
            st = full_state(self.conn, t, list(add), critical=False, use_measured=False)
            self.judged[key] = propose.judge(ctx, st, list(add), [])
        return self.judged[key]


def _label(a: str, names: dict) -> str:
    return ai_step.change_label(a, names)


def _week(ev: _Evaluator, subs, lines, week_start, w0, w1, prev: list, names: dict, peak: int) -> dict:
    conn = ev.conn
    days = [w0.date() + timedelta(days=i) for i in range((w1.date() - w0.date()).days + 1)]
    pts = {datetime.combine(d, datetime.min.time()).replace(hour=peak) for d in days}
    pts = {p for p in pts if w0 <= p < w1} | _change_instants(conn, subs, lines, w0, w1)
    if not pts:
        pts = {w0}
    groups: dict = {}                       # signature -> instants (sorted)
    for p in sorted(pts):
        groups.setdefault(_signature(conn, p), []).append(p)
    inst = [(sig, ts[0], len(ts)) for sig, ts in groups.items()]
    inst.sort(key=lambda x: x[1])
    ctxs = {sig: ev.ref(sig, t) for sig, t, _ in inst}

    # risks of the week, from the first computation (first instant where each constraint appears)
    risks, seen = [], set()
    for sig, t, _ in inst:
        for c in ctxs[sig]["base"]["constraints"]:
            if c["type"] in propose.PROBLEMS and c["message"] not in seen and len(risks) < MAX_RISKS:
                seen.add(c["message"])
                risks.append({"at": fmt(t), "level": c["level"], "type": c["type"], "title": c["title"],
                              "serious": c["level"] == "critique" and c["type"] != "n1",
                              "message": c["message"], "line_ids": c["line_ids"], "substation_ids": c["substation_ids"]})
    worst_sig, worst_t, _ = max(inst, key=lambda x: (_worst_key(ctxs[x[0]]["s0"]), -x[1].timestamp()))
    s_ref = ctxs[worst_sig]["s0"]
    week = {
        "week": f"{week_start.isocalendar()[0]}-S{week_start.isocalendar()[1]:02d}", "start": fmt(w0), "end": fmt(w1),
        "instants": len(pts), "evaluated": len(inst), "checked": [fmt(t) for _, t, _ in inst], "worst_at": fmt(worst_t), "worst_label": human(worst_t),
        "map_at": _map_instant(conn, worst_t, worst_sig), "risks": risks, "reference": _public(s_ref),
        "config": [], "recommended": None, "rejected": [], "variants_tested": 0,
    }
    needs = [(sig, t) for sig, t, _ in inst if ctxs[sig]["actionable"] or ctxs[sig]["threshold"]]
    if not needs:
        week.update(status="ok", reason="Aucun problème qu'une manœuvre puisse traiter (N-1 seul : pas de manœuvre).")
        week["changes"] = _changes([], prev, names, w0)
        return week

    bouclages = sorted({b for sig, _, _ in inst for b in ctxs[sig]["bouclages"]})
    cands = [tuple(f"CLOSE:{b}" for b in c) for k in range(1, propose.MAX_CLOSE + 1) for c in combinations(bouclages, k)]
    cands.sort(key=lambda c: (len(c), len(set(c) ^ set(prev)), c))
    if tuple(sorted(prev)) in set(map(tuple, map(sorted, cands))):   # the previous week's configuration is tried first
        cands.sort(key=lambda c: (sorted(c) != sorted(prev),))
    cands = cands[:MAX_VARIANTS]
    week["variants_tested"] = len(cands)

    best, rejected = None, []
    for add in cands:
        res, why, improved = [], None, None
        for sig, t, _ in inst:
            j = ev.judge(sig, t, add)
            if j.get("why", "").startswith("crée une contrainte critique"):
                why = f"{j['why']} ({human(t)})"
                break
            if propose._main(j["s1"]) > ctxs[sig]["m0"]:
                why = f"moins bon que la référence le {human(t)}"
                break
            if j["ok"] and improved is None:
                improved = (sig, t, j)
            res.append((sig, t, j))
        labels = [_label(a, names) for a in add]
        if why is None and improved is None:
            why = "n'améliore l'état à aucun instant de la semaine"
        if why:
            rejected.append({"actions": list(add), "labels": labels, "why": why})
            continue
        worst = tuple(max(j["s1"][k] for _, _, j in res) for k in MAIN)
        total = tuple(round(sum(j["s1"][k] for _, _, j in res), 1) for k in MAIN)
        n1 = (max(j["s1"]["postes_n1_fragiles"] for _, _, j in res), sum(j["s1"]["postes_n1_fragiles"] for _, _, j in res))
        key = (worst, total, len(set(add) ^ set(prev)), len(add), n1,
               max((j["s1"]["max_loading_pct"] or 0) for _, _, j in res), add)
        if best is None or key < best["key"]:
            best = {"key": key, "add": list(add), "res": res, "improved": improved, "labels": labels}

    rejected.sort(key=lambda r: (not r["why"].startswith("crée"), r["why"].startswith("n'améliore")))
    week["rejected"] = rejected[:6]
    if best is None:
        week.update(status="none", reason="Problème détecté, mais aucune configuration testée ne l'améliore sans créer "
                                          "de contrainte critique à un autre instant de la semaine.")
        week["changes"] = _changes([], prev, names, w0)
        return week

    sig_i, t_i, j_i = best["improved"]
    after_worst = next(j for sig, _, j in best["res"] if sig == worst_sig)
    week.update(status="change", config=best["add"], changes=_changes(best["add"], prev, names, w0))
    week["recommended"] = {
        "actions": best["add"], "labels": best["labels"],
        "effective_from": fmt(w0), "effective_until": fmt(w1), "first_needed_at": fmt(t_i),
        "first_needed_label": human(t_i), "after": _public(after_worst["s1"]),
        "reasons": propose._reasons(ctxs[sig_i], j_i["s1"], best["add"], [], j_i["relieved"], j_i["rule"]),
    }
    week["reason"] = (f"Meilleure configuration testée sur {len(cands)} : elle améliore l'état dès le {human(t_i)} "
                      f"sans contrainte critique nouvelle ni dégradation aux {len(inst)} instants évalués.")
    return week


def _map_instant(conn, t: datetime, sig) -> str:
    """The map works by the hour: the next full hour when it shows the same network, else the exact instant."""
    if t.minute == 0:
        return fmt(t)
    up = t.replace(minute=0) + timedelta(hours=1)
    return fmt(up) if _signature(conn, up) == sig else fmt(t)


def _changes(config: list, prev: list, names: dict, at: datetime) -> list:
    """Manoeuvres compared with the previous week (closing a bouclage, or opening it again: back to normal)."""
    out = [{"action": a, "label": _label(a, names), "kind": "fermer", "at": fmt(at)} for a in config if a not in prev]
    out += [{"action": a, "label": f"Rouvrir {names.get(a[6:], a[6:])} (retour à l'exploitation normale)",
             "kind": "rouvrir", "at": fmt(at)} for a in prev if a not in config]
    return out


def plan(conn, start: datetime, end: datetime) -> dict:
    if end <= start:
        raise ValueError("La date de fin doit être après la date de début.")
    if (end - start).days > MAX_DAYS:
        raise ValueError("Période limitée à un an.")
    t_start = time.perf_counter()
    subs, lines = load_topology(conn)
    names = {x["id"]: x["name"] for x in subs + lines}
    weekly = any(s.get("weekly_loads") for s in subs)
    peak = peak_hour()
    ev = _Evaluator(conn)
    weeks, prev = [], []
    monday = datetime.combine(start.date() - timedelta(days=start.weekday()), datetime.min.time())
    while monday < end:
        w0, w1 = max(monday, start), min(monday + timedelta(days=7), end)
        wk = _week(ev, subs, lines, monday, w0, w1, prev, names, peak)
        weeks.append(wk)
        prev = wk["config"]
        monday += timedelta(days=7)
    counts = {k: sum(1 for w in weeks if w["status"] == k) for k in STATUS}
    # first serious problem (poste cut, load shed, overload...); N-1 alone is a fragility, listed but not highlighted
    first_risk = next((r for w in weeks for r in w["risks"] if r["serious"]), None)
    return {
        "start": fmt(start), "end": fmt(end), "weeks": weeks, "counts": counts, "labels": STATUS,
        "first_critical": first_risk, "evaluations": ev.evaluations,
        "duration_s": round(time.perf_counter() - t_start, 1),
        "method": {
            "demand": ("pointe hebdomadaire Q80 du jeu de référence, appliquée toute la semaine" if weekly else
                       f"profil horaire × mensuel du jeu démo (pointe journalière à {peak} h)"),
            "instants": f"pointe de chaque jour ({peak} h) et chaque changement du réseau dans la semaine "
                        "(début et fin des travaux, y compris chaque fenêtre journalière, mises en service)",
            "transits": "estimation DC pour la référence et chaque variante (mêmes instants, même demande)",
            "variants": f"fermer 1 à {propose.MAX_CLOSE} bouclages, au plus {MAX_VARIANTS} configurations par semaine, "
                        "plus « aucun changement » ; jamais d'annulation d'un défaut ou d'un chantier, jamais d'ouvrage créé",
            "ranking": "postes non alimentés, déficit de reprise HTA, puissance non desservie, surcharges (valeur la plus "
                       "défavorable de la semaine), puis le moins de changements par rapport à la semaine précédente, le "
                       "moins de manœuvres, puis N-1 non garanti (le N-1 seul ne justifie pas une manœuvre de plus) : "
                       "meilleure configuration testée, pas un optimum global",
        },
    }
