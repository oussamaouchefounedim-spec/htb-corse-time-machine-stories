"""Contre-expertise ("Red Team"): an independent, adversarial review of a strategy study (network at `at` with
the changes `out` of the selected strategy).

It does not compute a new answer: it challenges the study and says what evidence supports or weakens its
conclusion. Deterministic, read only (nothing is written: no network, simulation or event is modified).

Three kinds of findings only:
- "verifie"   A. VERIFIED ISSUE: a contradiction or condition supported by the available data;
- "hypothese" B. ASSUMPTION TO REVIEW: the result depends on an estimated value or an approximate model;
- "manquant"  C. EVIDENCE MISSING: the conclusion cannot be established with the available data.
A finding exists only when its detection rule fires: nothing is added to fill the interface.

Every finding carries: title, severity (when justified), explanation, affected elements / period, evidence,
source, detection rule, limitations, recommended human verification, and the lines / postes to highlight
**only when the spatial association is justified** (electrical results, a value read at the poste itself).
Regional values (weather points, fire danger cells) never point at a line: the line routes are unknown.

External observations (weather, fire danger, terrain, roads) are listed with their source, URL, retrieval time,
observation / forecast date, location or cell, resolution and nature. A source that cannot be reached is
reported as unavailable; no value is ever invented in its place. There is no overall safety score.
"""
import math
from datetime import date, datetime, timedelta, timezone

from . import fire, roads, terrain, transits, weather
from .config import settings
from .risks import scan
from .scenarios import flow_changes, summary
from .service import full_state
from .state import active_events
from .timeutil import fmt, now as now_fn

KIND_ORDER = {"verifie": 0, "hypothese": 1, "manquant": 2}
SEV_ORDER = {"haute": 0, "moyenne": 1, "basse": 2, None: 3}
FORECAST_DAYS = weather.FORECAST_DAYS
MODEL = {"name": "Modèle de l'application (calcul DC + analyse topologique N-1)", "nature": "modèle"}
DB_SOURCE = {"name": "Base réseau de l'application (postes, lignes, événements)", "nature": "données d'entrée"}
REGIONAL = "Valeur régionale : elle ne prouve pas l'exposition d'une ligne précise (tracé réel des lignes inconnu)."


def _cfg() -> dict:
    return settings()["review"]


def _finding(fid, category, kind, title, message, why, verify, *, evidence=(), lines=(), subs=(), source=None,
             confidence="moyenne", tag="", severity=None, rule="", limitations=(), elements=(), period="", missing="") -> dict:
    """tag: very short label shown as a callout on the map (3D view). lines / subs: ids to highlight, only when the
    spatial association is justified. elements: names of what is concerned (shown even without highlight)."""
    return {"id": fid, "category": category, "kind": kind, "title": title, "tag": tag or title, "severity": severity,
            "message": message, "why": why, "verify": verify, "rule": rule, "limitations": list(limitations), "missing": missing,
            "affected": {"elements": list(elements), "period": period},
            "evidence": [{"label": a, "value": b} for a, b in evidence], "line_ids": list(lines), "substation_ids": list(subs),
            "source": source or MODEL, "confidence": confidence}


def _label(sim_id: str, names: dict) -> str:
    if sim_id.startswith("CLOSE:"):
        return f"Fermeture du bouclage {names.get(sim_id[6:], sim_id[6:])}"
    if sim_id.startswith("BUS:"):
        return f"Consignation du jeu de barres 90 kV de {sim_id[4:]}"
    if sim_id.startswith("TR:"):
        _, sub, tr = sim_id.split(":", 2)
        return f"Ouverture du transformateur {tr} de {sub}"
    return f"Ouverture de {names.get(sim_id, sim_id)}"


def _when(t: datetime) -> str:
    return t.strftime("%d/%m/%Y %H:%M")


# ---------- stress tests ----------
def _scale_lines(f):
    def tweak(s):
        for l in s["lines"]:
            l["capacity_mw"] = (l.get("capacity_mw") or 0) * f
            l["usable_mw"] = round((l.get("usable_mw") or 0) * f, 1)
    return tweak


def _scale_load(f):
    def tweak(s):
        for sub in s["substations"]:
            if sub.get("load_mw"):
                sub["load_mw"] *= f
    return tweak


def _scale_backup(f):
    def tweak(s):
        for sub in s["substations"]:
            if sub.get("backup_mw") is not None:
                sub["backup_mw"] *= f
    return tweak


def _overloads(st) -> dict:
    return {c["line_ids"][0]: c["message"] for c in st["constraints"] if c["type"] == "surcharge" and c["line_ids"]}


def _partial_hta(st) -> dict:
    return {c["substation_ids"][0]: c["message"] for c in st["constraints"]
            if c["type"] == "secours" and c["level"] == "critique" and c["substation_ids"]}


def _what_changes(base, b0, st) -> tuple[list[str], list[str], list[str], bool]:
    """Conclusions of the study that no longer hold in the stressed state: (texts, line ids, poste ids, cut?)."""
    b1 = summary(st)
    names = {x["id"]: x["name"] for x in st["substations"] + st["lines"]}
    cut = sorted(b1["_cut"] - b0["_cut"])
    out = [f"{names[i]} n'est plus alimenté" for i in cut]
    o0 = _overloads(base)
    new_over = {lid: m for lid, m in _overloads(st).items() if lid not in o0}
    out += list(new_over.values())
    h0 = _partial_hta(base)
    new_hta = {sid: m for sid, m in _partial_hta(st).items() if sid not in h0}
    out += [f"reprise HTA devenue partielle : {m}" for m in new_hta.values()]
    if b1["shed_mw"] - b0["shed_mw"] >= 0.5:
        out.append(f"puissance non desservie : {b0['shed_mw']:.1f} → {b1['shed_mw']:.1f} MW")
    shed = [s["id"] for s in st["substations"] if (s.get("load_mw") or 0) - (s.get("served_mw") or 0) >= 0.5]
    severe = bool(cut) or b1["shed_mw"] - b0["shed_mw"] >= 0.5
    return out, list(new_over), cut + list(new_hta) + (shed if b1["shed_mw"] - b0["shed_mw"] >= 0.5 else []), severe


def stress_tests(conn, t, out, base) -> tuple[list, list]:
    c = _cfg()["stress"]
    b0 = summary(base)
    tests, findings = [], []
    specs = [
        ("capacite", f"Capacités des lignes {c['capacity_pct']:+d} %", _scale_lines(1 + c["capacity_pct"] / 100),
         "Les capacités des lignes sont estimées (le classeur ne donne pas de valeur thermique).",
         "Obtenir les capacités réelles (intensités admissibles, saison) des lignes citées.",
         "capacités thermiques réelles des lignes"),
        ("charge", f"Consommation {c['load_pct']:+d} %", _scale_load(1 + c["load_pct"] / 100),
         "La consommation de la période est une estimation (pointe Q80 de la semaine ou profil).",
         "Comparer avec la prévision de consommation à jour pour la période des travaux.",
         "prévision de consommation de la période"),
        ("reprise", f"Capacité de reprise HTA {c['backup_pct']:+d} %", _scale_backup(1 + c["backup_pct"] / 100),
         "La reprise par le réseau HTA est une valeur saisonnière globale par poste.",
         "Faire confirmer la reprise HTA réellement disponible (schéma d'exploitation HTA, équipes).",
         "schéma d'exploitation HTA du jour"),
    ]
    for key, label, tweak, why, verify, missing in specs:
        st = full_state(conn, t, out, use_measured=False, tweak=tweak)
        changes, lids, sids, severe = _what_changes(base, b0, st)
        tests.append({"id": key, "label": label, "holds": not changes, "changes": changes[:6], "line_ids": lids, "substation_ids": sids})
        if changes:
            names = {x["id"]: x["name"] for x in st["substations"] + st["lines"]}
            findings.append(_finding(
                f"stress:{key}", "electrique", "hypothese", f"Conclusion sensible à l'hypothèse : {label.lower()}",
                f"Avec {label.lower()}, la conclusion de l'étude ne tient plus : " + " ; ".join(changes[:3])
                + (" …" if len(changes) > 3 else "") + ".",
                why, verify, evidence=[("Test", f"même étude, même date, seule l'hypothèse « {label} » change")]
                + [("Change", ch) for ch in changes[:6]],
                lines=lids, subs=sids, confidence="élevée", tag=f"SI {label.upper()}",
                severity="haute" if severe else "moyenne",
                rule=f"L'étude est recalculée avec « {label} » ; constat si un poste est coupé, une surcharge, une reprise HTA "
                     "partielle ou de la puissance non desservie apparaît qui n'existait pas dans l'étude.",
                limitations=["Variation uniforme sur tout le réseau : un écart réel serait local.",
                             "Même modèle DC que l'étude : le test mesure la sensibilité, pas la vérité."],
                elements=[names.get(i, i) for i in lids + sids], period=_when(t), missing=missing))
    return tests, findings


# ---------- model vs measurements ----------
def _analogue(t: datetime) -> datetime | None:
    """The study instant if it has measurements, else the same calendar hour of an earlier year that has some."""
    now = now_fn()
    for back in range(0, 4):
        try:
            ta = t.replace(year=min(t.year, now.year) - back)
        except ValueError:
            continue
        if ta <= now and transits.measured(ta):
            return ta
    return None


def model_vs_measured(conn, t, relevant: set) -> tuple[dict | None, list]:
    c = _cfg()
    ta = _analogue(t)
    src = {"name": "Base des transits mesurés (transits.sqlite)", "nature": "mesure"}
    if ta is None:
        return None, [_finding(
            "mesures:absentes", "qualite", "manquant", "Aucune mesure pour valider le modèle à cette période",
            "La base des transits ne contient aucune mesure à cette heure ni au même moment des années précédentes : "
            "les transits de l'étude sont une estimation DC non confrontée au réseau réel.",
            "Une surcharge ou une marge calculée peut être fausse si le modèle s'écarte du réseau réel.",
            "Confronter les transits estimés aux télémesures disponibles pour une situation comparable.",
            source=src, confidence="élevée", severity="moyenne",
            rule="Recherche de transits mesurés à l'instant étudié, puis au même jour et à la même heure des 3 années précédentes.",
            limitations=["La base des transits ne couvre qu'une partie de l'historique."], period=_when(t),
            missing="transits mesurés pour une situation comparable")]
    meas = transits.measured(ta)
    dc = full_state(conn, ta, [], use_measured=False)
    rows = []
    for l in dc["lines"]:
        m, e = meas.get(l["id"]), l.get("flow_mw")
        if m is None or e is None or abs(m) < 5:
            continue
        gap = abs(abs(e) - abs(m))
        rows.append({"line_id": l["id"], "name": l["name"], "measured_mw": round(abs(m), 1), "model_mw": round(abs(e), 1),
                     "gap_mw": round(gap, 1), "gap_pct": round(gap / abs(m) * 100)})
    if not rows:
        return None, []
    rows.sort(key=lambda r: -r["gap_pct"])
    median = sorted(r["gap_pct"] for r in rows)[len(rows) // 2]
    same = ta == t
    when = _when(ta)
    info = {"at": fmt(ta), "same_instant": same, "lines": len(rows), "median_gap_pct": median, "worst": rows[:5]}
    bad = [r for r in rows if r["line_id"] in relevant and r["gap_pct"] >= c["measured_gap_pct"] and r["gap_mw"] >= c["measured_gap_mw"]]
    source = {"name": "Base des transits mesurés (transits.sqlite) comparée au calcul DC", "nature": "mesure / modèle",
              "period": when, "resolution": "horaire, par ligne"}
    rule = (f"Écart |modèle| − |mesure| ≥ {c['measured_gap_pct']} % et ≥ {c['measured_gap_mw']} MW sur une ligne que l'étude "
            "modifie, charge davantage ou qui dépasse le seuil de charge élevée ; lignes à moins de 5 MW mesurés ignorées.")
    findings = []
    if bad:
        findings.append(_finding(
            "mesures:ecart", "qualite", "verifie", "Le modèle s'écarte des mesures sur des lignes de l'étude",
            f"Au {when}{'' if same else ' (même jour et même heure, année mesurée)'}, le calcul DC s'écarte des mesures "
            f"de plus de {c['measured_gap_pct']} % sur {len(bad)} ligne(s) que l'étude sollicite "
            f"(écart médian sur tout le réseau : {median} %).",
            "Les marges et surcharges de l'étude viennent de ce même calcul : sur ces lignes, elles sont moins fiables.",
            "Recaler l'estimation sur ces lignes (plan de production, réactances, capacités) ou s'appuyer sur un calcul de répartition complet.",
            evidence=[(r["name"], f"mesuré {r['measured_mw']:.0f} MW · modèle {r['model_mw']:.0f} MW · écart {r['gap_pct']} %") for r in bad[:6]],
            lines=[r["line_id"] for r in bad], source=source, confidence="élevée", tag="MODÈLE ≠ MESURES",
            severity="haute" if not same and median >= c["measured_gap_pct"] or len(bad) >= 3 else "moyenne", rule=rule,
            limitations=(["Comparaison faite sur une année passée : la situation future peut différer."] if not same else [])
            + ["Sens des transits ignoré (valeurs absolues)."],
            elements=[r["name"] for r in bad], period=when))
    elif not same:
        findings.append(_finding(
            "mesures:analogue", "qualite", "hypothese", "Transits de l'étude : estimation seulement",
            f"La date étudiée est dans le futur : aucun transit ne peut être mesuré. Au même moment d'une année mesurée "
            f"({when}), le modèle reste proche des mesures sur les lignes de l'étude (écart médian réseau {median} %).",
            "Le futur peut différer du passé (production, consommation, ouvrages nouveaux).",
            "Revoir l'étude avec les prévisions de production et de consommation de la période.",
            evidence=[(r["name"], f"mesuré {r['measured_mw']:.0f} MW · modèle {r['model_mw']:.0f} MW") for r in rows[:3]],
            source=source, confidence="moyenne", severity="basse", rule=rule,
            limitations=["Année analogue : même jour et même heure, pas la même situation de réseau."], period=_when(t),
            missing="prévisions de production et de consommation de la période"))
    return info, findings


# ---------- electrical results of the study (N-1, HTA, assumptions) ----------
def n1_findings(base, ref, t) -> list:
    names = {x["id"]: x["name"] for x in base["lines"] + base["substations"]}
    before = {s["id"] for s in ref["substations"] if s.get("security") == "n1_fragile"}
    f = []
    for c in base["constraints"]:
        if c["type"] != "n1" or not c["substation_ids"]:
            continue
        sid = c["substation_ids"][0]
        new = sid not in before
        f.append(_finding(
            f"n1:{sid}", "n1", "verifie",
            f"{names.get(sid, sid)} en N-1 non garanti " + ("à cause de la stratégie" if new else "pendant l'étude"),
            c["message"] + ("." if new else " (déjà le cas sans la stratégie à cette date)."),
            "Pendant l'étude, une seule défaillance supplémentaire couperait ce poste.",
            "Vérifier la parade prévue (reprise HTA, astreinte, report des travaux) en cas de perte de la ligne citée.",
            evidence=[("Chemins d'alimentation", "1 (analyse topologique)")] + [("Détail", d) for d in c["details"][:3]]
            + [("Sans la stratégie", "N-1 non garanti" if not new else "N-1 garanti")],
            lines=c["line_ids"], subs=[sid], confidence="élevée", tag="N-1 NON GARANTI",
            severity="haute" if c["level"] == "critique" or new else "moyenne",
            rule="Analyse topologique : nombre de chemins indépendants entre les sources et le poste ; 1 seul = N-1 non garanti. "
                 "Comparé au même instant sans la stratégie.",
            limitations=["Topologie seulement : une ligne restante pourrait aussi être surchargée après la défaillance."],
            elements=[names.get(sid, sid)] + [names.get(l, l) for l in c["line_ids"]], period=_when(t)))
    return f


def hta_findings(base, t) -> list:
    c = _cfg()
    f = []
    for s in base["substations"]:
        if s.get("security") != "non_alimente" or s["kind"] != "poste" or not s["active"]:
            continue
        b = s.get("backup")
        if not b:
            f.append(_finding(
                f"hta:inconnue:{s['id']}", "hta", "manquant", f"Reprise HTA de {s['name']} inconnue",
                f"{s['name']} est coupé dans l'étude ({(s.get('load_mw') or 0):.1f} MW) et les données ne donnent aucune capacité de "
                "reprise par le réseau HTA pour ce poste : on ne peut pas dire si la clientèle reste alimentée.",
                "C'est la question centrale d'une consignation qui coupe un poste.",
                "Obtenir la capacité de reprise HTA (saison, schéma d'exploitation) auprès de l'exploitant HTA.",
                subs=[s["id"]], source=DB_SOURCE, confidence="élevée", severity="haute", tag="REPRISE HTA INCONNUE",
                rule="Poste coupé dans l'étude sans valeur de reprise HTA (été / hiver) dans les données.",
                elements=[s["name"]], period=_when(t), missing="capacité de reprise HTA du poste"))
            continue
        if not b["full"]:
            f.append(_finding(
                f"hta:partielle:{s['id']}", "hta", "verifie", f"Reprise HTA partielle de {s['name']}",
                f"{s['name']} est coupé : {b['need_mw']:.1f} MW à reprendre pour {b['backup_mw']:.1f} MW reprenables "
                f"({b['season']}) : {b['deficit_mw']:.1f} MW de clientèle ne seraient pas repris.",
                "L'étude conduit à couper de la clientèle si cette reprise est la seule parade.",
                "Confirmer la reprise réellement mobilisable et prévoir une solution pour le reste (groupe, report, autre date).",
                evidence=[("À reprendre", f"{b['need_mw']:.1f} MW"), ("Reprenable", f"{b['backup_mw']:.1f} MW ({b['season']})"),
                          ("Déficit", f"{b['deficit_mw']:.1f} MW"),
                          ("Postes de reprise supposés", ", ".join(b.get("hta_from") or []) or "non déterminés")],
                subs=[s["id"]], source={**DB_SOURCE, "name": DB_SOURCE["name"] + " (reprise saisonnière)"}, confidence="élevée",
                severity="haute", tag=f"DÉFICIT HTA {b['deficit_mw']:.1f} MW",
                rule="Poste coupé : charge à reprendre comparée à la capacité de reprise HTA de la saison ; déficit ≥ 0,5 MW.",
                limitations=["Les postes voisins qui reprennent la charge ne sont pas dans les données (hypothèse : les plus proches)."],
                elements=[s["name"]], period=_when(t)))
            continue
        margin = (b["backup_mw"] - b["need_mw"]) / b["need_mw"] * 100 if b["need_mw"] else 100
        if abs(margin) <= c["hta_margin_pct"]:
            rule_txt = "pointe du soir Q80 de la semaine appliquée toute la semaine" if s.get("weekly_load") else "charge estimée"
            f.append(_finding(
                f"hyp:hta:{s['id']}", "hta", "hypothese", f"Reprise HTA de {s['name']} : conclusion à quelques MW près",
                f"{s['name']} est coupé ; reprise {b['backup_mw']:.1f} MW pour {b['need_mw']:.1f} MW à reprendre "
                f"(marge {margin:+.0f} %). La charge vient de la règle : {rule_txt}.",
                "Avec une marge aussi faible, l'hypothèse de charge décide à elle seule entre reprise totale et partielle.",
                "Vérifier la charge réelle attendue sur la période et la reprise HTA effectivement mobilisable.",
                evidence=[("À reprendre", f"{b['need_mw']:.1f} MW"), ("Reprise saison", f"{b['backup_mw']:.1f} MW ({b['season']})"),
                          ("Postes de reprise supposés", ", ".join(b.get("hta_from") or []) or "non déterminés")],
                subs=[s["id"]], confidence="élevée", severity="moyenne",
                tag=f"REPRISE HTA À {abs(b['backup_mw'] - b['need_mw']):.1f} MW PRÈS",
                rule=f"Poste coupé avec reprise totale mais marge ≤ {c['hta_margin_pct']} % de la charge à reprendre.",
                limitations=["Charge de la semaine estimée, pas mesurée le jour des travaux."],
                elements=[s["name"]], period=_when(t), missing="charge attendue du poste le jour des travaux"))
    return f


def assumptions(base, out, names, stress_held: set, relevant: set, t) -> list:
    c = _cfg()
    f = []
    loaded = [l for l in base["lines"] if (l.get("loading_pct") or 0) >= c["high_loading_pct"]]
    if loaded and "capacite" in stress_held:
        f.append(_finding(
            "hyp:capacites", "electrique", "hypothese", "Lignes chargées jugées sur des capacités estimées",
            f"{len(loaded)} ligne(s) dépassent {c['high_loading_pct']} % de charge dans l'étude ; leur capacité est une estimation.",
            "Une capacité réelle plus faible (été, état du conducteur) ferait apparaître une surcharge.",
            "Vérifier la capacité réelle de ces lignes pour la saison des travaux.",
            evidence=[(l["name"], f"{l['loading_pct']} % de {l['usable_mw']:.0f} MW (capacité estimée)") for l in loaded[:6]],
            lines=[l["id"] for l in loaded], confidence="élevée", tag="CAPACITÉ ESTIMÉE", severity="moyenne",
            rule=f"Ligne en service à ≥ {c['high_loading_pct']} % de sa capacité estimée (et le test de capacité ne fait pas basculer la conclusion).",
            limitations=["Le classeur ne contient pas les intensités admissibles."],
            elements=[l["name"] for l in loaded], period=_when(t), missing="capacités thermiques réelles"))

    default_x = [l for l in base["lines"] if l["id"] in relevant and l.get("reactance_ohm_per_km") is None]
    if default_x:
        x = settings()["analysis"]["reactance_ohm_per_km"]
        f.append(_finding(
            "hyp:reactance", "qualite", "hypothese", "Transits calculés avec une réactance par défaut",
            f"{len(default_x)} ligne(s) sollicitée(s) par l'étude n'ont pas de réactance propre : le calcul DC utilise {x} Ω/km pour toutes. "
            "La répartition des transits entre chemins parallèles en dépend directement.",
            "Une réactance réelle différente déplace les transits d'un chemin à l'autre.",
            "Renseigner les réactances réelles (ou le type de conducteur) des lignes citées.",
            evidence=[(l["name"], f"{l['length_km']:.1f} km × {x} Ω/km (valeur par défaut)") for l in default_x[:6]],
            lines=[l["id"] for l in default_x], confidence="élevée", severity="basse", tag="RÉACTANCE PAR DÉFAUT",
            rule="Ligne modifiée, plus chargée ou chargée dans l'étude dont la réactance n'est pas renseignée.",
            limitations=["Effet non chiffré ici : il dépend des lignes voisines."],
            elements=[l["name"] for l in default_x], period=_when(t), missing="réactances réelles des lignes",
            source=DB_SOURCE))

    closed = [o[6:] for o in out if o.startswith("CLOSE:")]
    if closed:
        f.append(_finding(
            "manque:bouclage", "electrique", "manquant", "Fermeture de bouclage non vérifiée électriquement",
            "La stratégie ferme " + ", ".join(names.get(x, x) for x in closed) + " : l'outil vérifie la topologie et les transits DC, "
            "pas le synchronisme, les tensions, les protections ni la puissance de court-circuit.",
            "Une fermeture de boucle peut être refusée pour une raison que le modèle ne voit pas.",
            "Faire valider la manœuvre par les règles d'exploitation (écart de phase, réglages de protection).",
            lines=closed, confidence="élevée", tag="BOUCLAGE NON VÉRIFIÉ", severity="moyenne",
            rule="La stratégie contient une fermeture de bouclage (CLOSE:).",
            elements=[names.get(x, x) for x in closed], period=_when(t),
            missing="écart de phase, tensions, réglages de protection"))
    f.append(_finding(
        "manque:modele", "qualite", "manquant", "Ni tensions ni protections dans l'étude",
        "L'analyse est topologique (N-1 par chemins) et les transits sont en approximation DC : pas de tension, de pertes, "
        "de puissance réactive ni de comportement des protections.",
        "Une stratégie peut être acceptable en topologie et en transits mais pas en tension.",
        "Pour une décision réelle, confirmer avec un calcul de répartition complet (AC) et les plans de protection.",
        confidence="élevée", severity="moyenne",
        rule="Toujours présent : limite du modèle de l'application, quelle que soit l'étude.",
        period=_when(t), missing="calcul de répartition AC, plans de protection"))
    return f


# ---------- planned maintenance overlaps ----------
def overlap_findings(conn, t, out, base, names) -> tuple[list, list]:
    """Other planned works active at the study instant, and conflicts found by the risks engine around it."""
    c = _cfg()
    now = now_fn()
    evs = [e for e in active_events(conn, t, now).values() if e["status"] in ("consignee", "defaut", "degrade")]
    strategy_lines = {o for o in out if ":" not in o}
    others = [e for e in evs if e["line_id"] not in strategy_lines and e["source"] == "previsionnel"]
    works = [{"work_ref": e.get("work_ref"), "line": names.get(e["line_id"], e["line_id"]), "line_id": e["line_id"],
              "start": e["start_ts"], "end": e["end_ts"], "status": e["status"], "regime": e.get("regime")} for e in others]
    findings = []
    if t <= now:
        return works, findings
    window = (t - timedelta(days=c["overlap_days"]), t + timedelta(days=c["overlap_days"]))
    hits = [h for h in scan(conn, window=window)]
    sec = {"securise": "sécurisé", "n1_fragile": "N-1 non garanti", "non_alimente": "non alimenté"}

    def issue_txt(i):
        if i["type"] == "poste":
            return f"{i['name']} passe de « {sec.get(i['before'], i['before'])} » à « {sec.get(i['after'], i['after'])} »"
        if i["type"] == "surcharge":
            return f"{i['name']} en surcharge ({i['before']} → {i['after']})"
        return f"{i['name']} : {i['before']} → {i['after']}"

    for h in hits:
        lines = [w["line_id"] for w in h["works"]] + [i["id"] for i in h["issues"] if i["type"] == "surcharge"]
        subs = [i["id"] for i in h["issues"] if i["type"] == "poste"]
        span = f"du {_when(datetime.fromisoformat(h['start']))} au {_when(datetime.fromisoformat(h['end']))}"
        findings.append(_finding(
            f"travaux:{h['start']}:{'+'.join(sorted(w['work_ref'] or w['line_id'] for w in h['works']))}", "travaux", "verifie",
            "Chevauchement de travaux programmés autour de l'étude",
            f"Le programme de travaux crée un risque {span} : " + " ; ".join(issue_txt(i) for i in h["issues"][:3])
            + ". Travaux en cause : " + ", ".join(f"{w['line_name']} ({w['work_ref'] or 'sans référence'})" for w in h["works"]) + ".",
            "Une étude faite sur une seule consignation peut ignorer une autre consignation qui se superpose.",
            "Vérifier que l'étude tient compte de ces travaux, ou décaler l'un d'eux (onglet Planning & risques : dates sûres proposées).",
            evidence=[(w["line_name"], f"{w['start_ts']} → {w['end_ts']} · {w['cause'] or 'cause non renseignée'}") for w in h["works"]]
            + [("Gravité calculée", h["severity"])],
            lines=lines, subs=subs, source={"name": "Programme de travaux importé (line_events prévisionnels) + moteur de conflits",
                                            "nature": "données d'entrée / calcul"},
            confidence="élevée", severity="haute" if h["severity"] == "critique" else "moyenne", tag="TRAVAUX SIMULTANÉS",
            rule=f"Moteur de conflits (risks.scan) sur ± {c['overlap_days']} jours : réseau avec travaux comparé au réseau sans travaux "
                 "à chaque début de travaux ; seuls les travaux responsables du risque sont gardés.",
            limitations=["Le programme importé peut ne pas être à jour.", "Analyse topologique, sans les transits."],
            elements=[w["line_name"] for w in h["works"]] + [i["name"] for i in h["issues"]], period=span))
    return works, findings


# ---------- external context: weather ----------
def _km(a_lat, a_lon, b_lat, b_lon):
    return math.hypot((a_lat - b_lat) * 111.2, (a_lon - b_lon) * 111.2 * math.cos(math.radians(a_lat)))


def _groups(points_data: list, focus: list) -> dict:
    groups: dict = {}
    for s in focus:
        p = weather.nearest_point({"points": points_data}, s["lat"], s["lon"])
        groups.setdefault(p["name"], (p, []))[1].append(s)
    return groups


def weather_findings(t, focus: list, fetch: bool = True) -> tuple[dict, list, list, list]:
    """(block for the UI, findings, observations, sources)."""
    c = _cfg()
    days_ahead = (t.date() - date.today()).days
    block = {"status": "non utilisée", "source": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "points": [], "mode": None}
    findings, obs, sources = [], [], []
    if not c["weather_enabled"]:
        block["status"] = "désactivée"
        sources.append({"name": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "status": "désactivée"})
        return block, findings, obs, sources
    if not focus:
        return block, findings, obs, sources
    names = lambda subs: ", ".join(s["id"] for s in subs)

    # 1. forecast (study date in the next 16 days)
    if 0 <= days_ahead < FORECAST_DAYS:
        data, st = weather.forecast(fetch)
        sources.append({"name": weather.FORECAST_NAME, "url": weather.FORECAST_URL, "status": st,
                        "retrieved_at": data and data["retrieved_at"], "licence": "Open-Meteo, CC BY 4.0", "used_for": "prévision du jour étudié"})
        if data:
            block["mode"] = "prevision"
            for name, (p, subs) in _groups(data["points"], focus).items():
                v = weather.forecast_day(p, t)
                if not v:
                    continue
                o = {"source": weather.FORECAST_NAME, "url": weather.FORECAST_URL, "retrieved_at": data["retrieved_at"],
                     "date": t.date().isoformat(), "location": f"point régional « {name} » ({p['lat']:.2f}, {p['lon']:.2f})",
                     "resolution": "journalière, maille de modèle ≈ 2 à 11 km", "nature": "prévision (modèle)", "postes": [s["id"] for s in subs],
                     "values": {"rafale max (km/h)": v.get("wind_gusts_10m_max"), "neige (cm)": v.get("snowfall_sum"),
                                "température min (°C)": v.get("temperature_2m_min")}}
                obs.append(o)
                bad = [(k, x) for k, x, lim, up in (("rafales", v.get("wind_gusts_10m_max"), c["gust_kmh"], True),
                                                    ("neige", v.get("snowfall_sum"), c["snow_cm"], True),
                                                    ("gel", v.get("temperature_2m_min"), c["frost_c"], False))
                       if x is not None and (x >= lim if up else x <= lim)]
                if bad:
                    findings.append(_finding(
                        f"meteo:prevision:{name}", "meteo", "verifie", f"Prévision météo défavorable le jour de l'étude ({name})",
                        f"Prévision pour le {t.strftime('%d/%m/%Y')} au point régional « {name} » : rafales {v.get('wind_gusts_10m_max')} km/h, "
                        f"neige {v.get('snowfall_sum')} cm, minimum {v.get('temperature_2m_min')} °C. {REGIONAL}",
                        "Le réseau est affaibli par la consignation : un défaut météo sur une ligne restée en service a plus de conséquences, "
                        "et les travaux en hauteur peuvent être interdits.",
                        "Revoir la prévision la veille, appliquer les consignes vent / neige des équipes, prévoir une date de repli.",
                        evidence=[("Postes rattachés à ce point", names(subs))] + [(k, str(x)) for k, x in bad],
                        source={"name": weather.FORECAST_NAME, "url": weather.FORECAST_URL, "retrieved_at": data["retrieved_at"],
                                "period": t.strftime("%d/%m/%Y"), "nature": "prévision (modèle)", "resolution": o["resolution"]},
                        severity="moyenne", tag="MÉTÉO DÉFAVORABLE",
                        rule=f"Prévision journalière au point régional : rafales ≥ {c['gust_kmh']} km/h, neige ≥ {c['snow_cm']} cm "
                             f"ou minimum ≤ {c['frost_c']} °C (seuils de l'équipe, réglables).",
                        limitations=[REGIONAL, "Une prévision change d'un jour à l'autre."],
                        elements=[s["id"] for s in subs], period=t.strftime("%d/%m/%Y")))
        else:
            findings.append(_unavailable("meteo:prevision", weather.FORECAST_NAME, weather.FORECAST_URL, st, t, "prévision météo du jour étudié"))

    # 2. observed (past) / normals of the period (reanalysis)
    data, status = weather.load(fetch)
    sources.append({"name": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "status": status if status != "ok" else "ok",
                    "retrieved_at": data and data["retrieved_at"], "licence": "Open-Meteo, CC BY 4.0 (ERA5 : Copernicus C3S)",
                    "used_for": "météo observée (réanalyse) et normales de la période"})
    block["status"] = status
    if data is None:
        if status != "disabled":
            findings.append(_unavailable("meteo:archive", weather.SOURCE_NAME, weather.SOURCE_URL, status, t, "météo observée et normales de la période"))
        return block, findings, obs, sources
    block.update(retrieved_at=data["retrieved_at"], years=data["years"])
    if days_ahead >= FORECAST_DAYS:
        findings.append(_finding(
            "meteo:horizon", "meteo", "manquant", "Pas de prévision météo ni de danger feu à cette échéance",
            f"La date étudiée est à {days_ahead} jours : aucune prévision n'existe (horizon {FORECAST_DAYS} jours pour la météo, "
            f"environ 3 jours pour le danger feu EFFIS). Seules les normales des années passées sont disponibles.",
            "Les conditions réelles le jour des travaux peuvent différer fortement des normales.",
            "Consulter les prévisions quelques jours avant les travaux et prévoir une date de repli.",
            source={"name": "Horizon des prévisions Open-Meteo et EFFIS", "url": weather.FORECAST_URL, "nature": "déduit"},
            confidence="élevée", severity="basse", rule=f"Date étudiée à plus de {FORECAST_DAYS} jours d'aujourd'hui.",
            period=t.strftime("%d/%m/%Y"), missing="prévision météo et danger feu du jour des travaux"))
    for name, (p, subs) in _groups(data["points"], focus).items():
        st = weather.window_stats(p, t)
        dist = max(_km(s["lat"], s["lon"], p["lat"], p["lon"]) for s in subs)
        block["points"].append({"name": name, "grid_elevation": p.get("grid_elevation"), "postes": [s["id"] for s in subs],
                                "max_km": round(dist), **st})
        period = f"{t.strftime('%d/%m')} ± {c['window_days']} j, années {st['years'][0]}–{st['years'][1]}"
        res = (f"journalière, maille ≈ 10 km (ERA5-Land) à 25 km (ERA5), point « {name} » (altitude de maille "
               f"{p.get('grid_elevation') or '?'} m, jusqu'à {round(dist)} km des postes)")
        source = {"name": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "retrieved_at": data["retrieved_at"], "period": period,
                  "resolution": res, "nature": "réanalyse (normales de la période)"}
        loc = f"point régional « {name} » ({p['lat']:.2f}, {p['lon']:.2f})"
        obs.append({"source": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "retrieved_at": data["retrieved_at"], "date": period,
                    "location": loc, "resolution": res, "nature": "réanalyse (statistiques de la période)", "postes": [s["id"] for s in subs],
                    "values": {f"jours avec rafales ≥ {c['gust_kmh']} km/h": f"{st['gust_days']} / {st['days']}",
                               "rafale max (km/h)": st["gust_max_kmh"], f"jours de neige ≥ {c['snow_cm']} cm": st["snow_days"],
                               f"jours de gel ≤ {c['frost_c']} °C": st["frost_days"]}})
        ev_base = [("Postes rattachés à ce point", names(subs)), ("Jours examinés", str(st["days"]))]
        o = st["observed"]
        if o:
            obs.append({"source": weather.SOURCE_NAME, "url": weather.SOURCE_URL, "retrieved_at": data["retrieved_at"],
                        "date": t.date().isoformat(), "location": loc, "resolution": res, "nature": "réanalyse (jour observé)",
                        "postes": [s["id"] for s in subs], "values": {"rafale max (km/h)": o.get("wind_gusts_10m_max"),
                                                                      "neige (cm)": o.get("snowfall_sum"), "température min (°C)": o.get("temperature_2m_min")}})
            if (o.get("wind_gusts_10m_max") or 0) >= c["gust_kmh"] or (o.get("snowfall_sum") or 0) >= c["snow_cm"]:
                findings.append(_finding(
                    f"meteo:observe:{name}", "meteo", "verifie", f"Conditions défavorables observées ce jour-là ({name})",
                    f"Le {t.strftime('%d/%m/%Y')} au point « {name} » : rafales max {o.get('wind_gusts_10m_max')} km/h, neige "
                    f"{o.get('snowfall_sum')} cm, minimum {o.get('temperature_2m_min')} °C. {REGIONAL}",
                    "Peut expliquer un défaut ou une consignation prolongée ce jour-là ; à croiser avec l'exploitation.",
                    "Croiser avec les comptes rendus d'exploitation de la journée.",
                    evidence=ev_base, confidence="moyenne", severity="basse", tag="MÉTÉO DU JOUR",
                    source={**source, "period": t.strftime("%d/%m/%Y"), "nature": "réanalyse (jour observé)"},
                    rule=f"Réanalyse du jour étudié : rafales ≥ {c['gust_kmh']} km/h ou neige ≥ {c['snow_cm']} cm.",
                    limitations=[REGIONAL, "Réanalyse : valeur de modèle recalée sur les observations, pas une station."],
                    elements=[s["id"] for s in subs], period=t.strftime("%d/%m/%Y")))
        if days_ahead >= FORECAST_DAYS:
            if st["gust_freq"] >= c["vigilance_freq"]:
                findings.append(_finding(
                    f"meteo:vent:{name}", "meteo", "hypothese", f"L'étude suppose un temps calme : vent fort fréquent à cette période ({name})",
                    f"Rafales ≥ {c['gust_kmh']} km/h sur {st['gust_days']} des {st['days']} jours de la période ces dernières années "
                    f"({round(st['gust_freq'] * 100)} %), maximum {st['gust_max_kmh']:.0f} km/h. {REGIONAL}",
                    "Le vent peut empêcher les travaux en hauteur ou provoquer un défaut sur une ligne restée en service, "
                    "alors que le réseau est affaibli par la consignation.",
                    "Vérifier les consignes de sécurité vent pour les équipes et prévoir une date de repli.",
                    evidence=ev_base + [("Seuil", f"{c['gust_kmh']} km/h (hypothèse, réglable)")], source=source,
                    confidence="moyenne", severity="basse", tag="VENT FORT FRÉQUENT",
                    rule=f"Fréquence des jours à rafales ≥ {c['gust_kmh']} km/h sur la même période des années passées ≥ "
                         f"{round(c['vigilance_freq'] * 100)} %.",
                    limitations=[REGIONAL, "Statistique du passé, pas une prévision."],
                    elements=[s["id"] for s in subs], period=period))
            if st["snow_freq"] >= c["vigilance_freq"] or st["frost_freq"] >= c["vigilance_freq"]:
                findings.append(_finding(
                    f"meteo:neige:{name}", "meteo", "hypothese", f"L'étude suppose un accès normal : neige ou gel fréquents ({name})",
                    f"Neige ≥ {c['snow_cm']} cm sur {st['snow_days']} jours et gel ≤ {c['frost_c']} °C sur {st['frost_days']} jours, "
                    f"sur {st['days']} jours examinés. {REGIONAL}",
                    "Accès plus long aux postes et risque de givre sur les lignes encore en service.",
                    "Vérifier l'accès hivernal des sites et la disponibilité des équipes d'intervention.",
                    evidence=ev_base, source=source, confidence="moyenne", severity="basse", tag="NEIGE / GEL FRÉQUENTS",
                    rule=f"Fréquence des jours de neige ou de gel sur la même période des années passées ≥ {round(c['vigilance_freq'] * 100)} %.",
                    limitations=[REGIONAL, "Statistique du passé, pas une prévision."],
                    elements=[s["id"] for s in subs], period=period))
    return block, findings, obs, sources


def _unavailable(fid, name, url, status, t, what) -> dict:
    return _finding(
        f"{fid}:indisponible", "qualite", "manquant", f"Source indisponible : {name}",
        f"La source n'a pas pu être consultée ({status}) : {what} non évalué(e). Aucune valeur n'est inventée à sa place.",
        "Absence de donnée ne veut pas dire absence de risque.",
        "Relancer la contre-expertise avec un accès Internet, ou consulter directement la source.",
        source={"name": name, "url": url, "nature": "indisponible"}, confidence="élevée", severity="basse",
        rule="Appel à la source en échec et aucune réponse en cache.", period=t.strftime("%d/%m/%Y"), missing=what)


# ---------- external context: wildfire danger ----------
def fire_findings(t, focus: list, fetch: bool = True) -> tuple[dict, list, list]:
    c = _cfg()
    ctx = fire.context(t.date(), focus, fetch)
    src = {"name": fire.SOURCE_NAME, "url": fire.SOURCE_URL, "status": ctx["status"], "retrieved_at": ctx.get("retrieved_at"),
           "licence": fire.LICENCE, "used_for": "danger d'incendie (indice FWI) autour des postes de l'étude"}
    findings, obs = [], []
    if not focus or ctx["status"] in ("désactivée", "non utilisée"):
        return src, findings, obs
    if ctx["status"].startswith("indisponible") or ctx["mode"] is None:
        findings.append(_unavailable("feu", fire.SOURCE_NAME, fire.SOURCE_URL, ctx["status"], t, "danger d'incendie"))
        return src, findings, obs
    subs = {s["id"]: s for s in focus}
    res = f"lecture de la carte EFFIS à {c['fire_px_deg']}° ; maille d'origine du modèle ≈ 0,1° (≈ 10 km)"
    if ctx["mode"] == "aucune":
        findings.append(_finding(
            "feu:sans_donnee", "feu", "manquant", "Danger d'incendie non documenté pour cette période",
            f"EFFIS ne publie aucun indice pour le {t.strftime('%d/%m')} ni pour ce jour les années disponibles. Aucune valeur n'est inventée.",
            "Le danger d'incendie conditionne l'accès aux sites et la tenue des lignes en été.",
            "Consulter la carte de danger feu (EFFIS, Météo-France) avant les travaux.",
            source={"name": fire.SOURCE_NAME, "url": fire.SOURCE_URL, "nature": "indisponible pour ces dates"},
            confidence="élevée", severity="basse", rule="Images EFFIS vides pour la date étudiée et le même jour des années passées.",
            period=t.strftime("%d/%m/%Y"), missing="indice de danger feu de la période"))
        return src, findings, obs
    if ctx["mode"] == "jour":
        hot = []
        for p in ctx["points"]:
            v = p["value"]
            if not v:
                continue
            obs.append({"source": fire.SOURCE_NAME, "url": fire.WMS_DOC, "retrieved_at": ctx["retrieved_at"], "date": ctx["days"][0],
                        "location": f"cellule centrée ({v['cell']['lat']}, {v['cell']['lon']}) autour de {p['id']}"
                                    + (f", décalée de {v['shift_px']} px (côte)" if v["shift_px"] else ""),
                        "resolution": res, "nature": ctx["nature"], "postes": [p["id"]],
                        "values": {"classe de danger": f"{v['class']} – {v['label']}", "FWI": v["fwi_range"]}})
            if v["class"] >= c["fire_high_class"]:
                hot.append((p["id"], v))
        if hot:
            top = max(v["class"] for _, v in hot)
            findings.append(_finding(
                "feu:jour", "feu", "verifie", f"Danger d'incendie {fire.LABELS[top][0]} autour de postes de l'étude",
                f"Le {t.strftime('%d/%m/%Y')}, l'indice forêt-météo EFFIS est en classe « {fire.LABELS[top][0]} » ou plus dans la zone de "
                f"{len(hot)} poste(s) concerné(s) par l'étude ({ctx['nature']}). {REGIONAL}",
                "Un départ de feu sous une ligne restée en service peut la mettre hors tension alors que le réseau est affaibli ; "
                "l'accès aux sites peut aussi être restreint.",
                "Consulter le niveau de danger et les restrictions d'accès du jour ; prévoir une date de repli si la consignation fragilise la zone.",
                evidence=[(sid, f"classe {v['class']} – {v['label']} (FWI {v['fwi_range']})") for sid, v in hot],
                subs=[sid for sid, _ in hot], severity="haute" if top >= c["fire_severe_class"] else "moyenne", tag="DANGER FEU",
                source={"name": fire.SOURCE_NAME, "url": fire.WMS_DOC, "retrieved_at": ctx["retrieved_at"], "period": t.strftime("%d/%m/%Y"),
                        "nature": ctx["nature"], "resolution": res},
                rule=f"Classe FWI EFFIS lue à la position du poste ≥ « {fire.LABELS[c['fire_high_class']][0]} » le jour étudié.",
                limitations=[REGIONAL, "Indice météorologique de danger, pas une observation de feu."],
                elements=[subs[sid]["name"] for sid, _ in hot], period=t.strftime("%d/%m/%Y")))
        return src, findings, obs
    # climatology
    usual = []
    for p in ctx["points"]:
        if not p["values"]:
            continue
        obs.append({"source": fire.SOURCE_NAME, "url": fire.WMS_DOC, "retrieved_at": ctx["retrieved_at"], "date": ", ".join(ctx["days"]),
                    "location": f"cellule de {p['id']} ({p['values'][0]['cell']['lat']}, {p['values'][0]['cell']['lon']})",
                    "resolution": res, "nature": ctx["nature"], "postes": [p["id"]],
                    "values": {"classes les années passées": ", ".join(f"{v['class']} – {v['label']}" for v in p["values"])}})
        if p["years"] >= 2 and p["high_years"] * 2 >= p["years"]:
            usual.append(p)
    if usual:
        findings.append(_finding(
            "feu:periode", "feu", "hypothese", "L'étude ne tient pas compte d'une période habituellement à danger d'incendie élevé",
            f"Le même jour calendaire ({', '.join(ctx['days'])}), le danger EFFIS était « élevé » ou plus au moins une année sur deux "
            f"autour de {len(usual)} poste(s) de l'étude. {REGIONAL}",
            "Si le danger est élevé le jour des travaux, une ligne restée en service est plus exposée et l'accès peut être restreint.",
            "Revoir le danger feu quelques jours avant les travaux ; envisager une période moins exposée pour une consignation qui fragilise la zone.",
            evidence=[(p["id"], f"{p['high_years']} année(s) sur {p['years']} en classe ≥ élevé") for p in usual],
            subs=[p["id"] for p in usual], severity="moyenne", tag="PÉRIODE À RISQUE FEU",
            source={"name": fire.SOURCE_NAME, "url": fire.WMS_DOC, "retrieved_at": ctx["retrieved_at"], "period": ", ".join(ctx["days"]),
                    "nature": ctx["nature"], "resolution": res},
            rule=f"Même jour calendaire des années disponibles (≥ 2) : classe ≥ « {fire.LABELS[c['fire_high_class']][0]} » au moins une année sur deux.",
            limitations=[REGIONAL, f"Peu d'années disponibles chez EFFIS ({len(ctx['days'])}) : tendance, pas statistique."],
            elements=[subs[p["id"]]["name"] for p in usual], period=", ".join(ctx["days"])))
    return src, findings, obs


# ---------- external context: terrain and mapped access ----------
def access_findings(t, focus: list, critical: set, fetch: bool = True) -> tuple[list, list, list]:
    """Copernicus altitude and OSM road distance of the postes of the study. A finding only for postes that may
    need an intervention during the study (cut, N-1 not guaranteed, or worked on)."""
    c = _cfg()
    terr = terrain.altitudes(focus, fetch)
    acc = roads.access(focus, fetch)
    sources = [
        {"name": terrain.SOURCE_NAME, "url": terrain.SOURCE_URL, "status": terr["status"], "retrieved_at": terr.get("retrieved_at"),
         "licence": terrain.LICENCE, "used_for": "altitude des postes (indépendante des tuiles de la vue 3D)"},
        {"name": roads.SOURCE_NAME, "url": roads.SOURCE_URL, "status": acc["status"], "retrieved_at": acc.get("retrieved_at"),
         "licence": roads.LICENCE, "used_for": "distance à la route cartographiée la plus proche",
         **({"version": f"base OSM du {acc['osm_base']}"} if acc.get("osm_base") else {})},
    ]
    findings, obs = [], []
    if not focus:
        return findings, obs, sources
    for s in focus:
        tv, av = terr["values"].get(s["id"]), acc["values"].get(s["id"])
        if tv:
            obs.append({"source": terrain.SOURCE_NAME, "url": terrain.SOURCE_URL, "retrieved_at": terr["retrieved_at"], "date": "modèle 2021 (statique)",
                        "location": f"point de grille à {tv['offset_m']} m de {s['id']} (tuile {tv['tile'][0]}, {tv['tile'][1]} de {tv['tile'][2]}°)",
                        "resolution": terr["resolution"], "nature": terr["nature"], "postes": [s["id"]],
                        "values": {"altitude (m)": tv["altitude_m"], "relief alentour (m)": f"{tv['range_m'][0]} – {tv['range_m'][1]}"}})
        if av:
            def txt(k):
                v = av[k]
                if not v:
                    return f"aucune dans la tuile (> {av['edge_m']} m)"
                return f"{v['distance_m']} m ({v['highway']})" + (" – peut-être plus proche dans la tuile voisine" if v.get("beyond_tile") else "")
            obs.append({"source": roads.SOURCE_NAME, "url": roads.SOURCE_URL, "retrieved_at": acc["retrieved_at"],
                        "date": f"base OSM du {acc.get('osm_base') or '?'}", "location": f"{s['id']} (tuile {av['tile'][0]}, {av['tile'][1]} de {av['tile'][2]}°)",
                        "resolution": "tracés vectoriels", "nature": acc["nature"], "postes": [s["id"]],
                        "values": {"route carrossable la plus proche": txt("road"), "piste la plus proche": txt("track")}})
        if s["id"] not in critical:
            continue
        road = av and av["road"]
        far = av is not None and (road is None or (road["distance_m"] > c["road_far_m"] and not road.get("beyond_tile")))
        high = tv is not None and tv["altitude_m"] >= c["access_altitude_m"]
        if far or (high and av is not None and road and road["distance_m"] > c["road_far_m"] / 2):
            ev = []
            if tv:
                ev.append(("Altitude (Copernicus DEM)", f"{tv['altitude_m']} m (relief alentour {tv['range_m'][0]} – {tv['range_m'][1]} m)"))
            ev.append(("Route carrossable cartographiée", f"{road['distance_m']} m ({road['highway']})" if road else f"aucune à moins de {av['edge_m']} m"))
            if av["track"]:
                ev.append(("Piste cartographiée", f"{av['track']['distance_m']} m"))
            findings.append(_finding(
                f"acces:{s['id']}", "terrain", "verifie", f"Accès cartographié limité à {s['name']}",
                f"{s['name']} est en situation fragile pendant l'étude et la route carrossable cartographiée la plus proche est "
                + (f"à {road['distance_m']} m" if road else f"à plus de {av['edge_m']} m") + (f", à {tv['altitude_m']} m d'altitude" if tv else "") + ".",
                "Si une intervention est nécessaire pendant les travaux (défaut, manœuvre locale), le délai d'accès compte.",
                "Vérifier l'accès réel du site (chemin privé, état de la piste, saison) et le délai d'intervention prévu.",
                evidence=ev, subs=[s["id"]], severity="moyenne", tag="ACCÈS DIFFICILE",
                source={"name": f"{roads.SOURCE_NAME} + {terrain.SOURCE_NAME}", "url": roads.SOURCE_URL,
                        "retrieved_at": acc.get("retrieved_at"), "nature": "cartographie collaborative / modèle de terrain",
                        "resolution": "tracés OSM ; altitude 90 m"},
                rule=f"Poste coupé, en N-1 non garanti ou travaillé dans l'étude, et route carrossable cartographiée à plus de "
                     f"{c['road_far_m']} m (ou plus de {c['road_far_m'] // 2} m au-dessus de {c['access_altitude_m']} m d'altitude).",
                limitations=["OSM peut ignorer un chemin d'accès privé au poste.", "Coordonnées du poste supposées exactes (jeu anonymisé).",
                             "Distance à vol d'oiseau, pas temps de trajet."],
                elements=[s["name"]], period=_when(t)))
    for name, data in ((terrain.SOURCE_NAME, terr), (roads.SOURCE_NAME, acc)):
        if data["status"].startswith("indisponible"):
            findings.append(_unavailable("terrain" if data is terr else "routes", name, data["url"], data["status"], t,
                                         "altitude des postes" if data is terr else "accès routier des postes"))
    return findings, obs, sources


# ---------- data version ----------
def _data_version(conn) -> dict:
    info = {}
    try:
        info = dict(conn.execute("SELECT key, value FROM dataset_info").fetchall())
    except Exception:  # noqa: BLE001 - older database
        pass
    last = conn.execute("SELECT id, imported_at FROM import_batches ORDER BY id DESC LIMIT 1").fetchone()
    tr = transits.measured_range() if hasattr(transits, "measured_range") else None
    return {"dataset": info.get("label", settings()["app"]["demo_badge"]),
            "last_import": {"id": last[0], "imported_at": last[1]} if last else None,
            "transits": tr}


LIMITATIONS = [
    "Transits en approximation DC et sécurité N-1 topologique : pas de tension, de pertes ni de protections.",
    "Capacités des lignes estimées : le classeur ne donne pas les intensités admissibles.",
    "Tracé réel des lignes inconnu : une donnée météo ou feu n'est jamais attribuée à une ligne.",
    "Coordonnées des postes du jeu anonymisé supposées exactes pour l'altitude et l'accès routier.",
    "Seuils météo, feu et accès : hypothèses de l'équipe, réglables dans la configuration.",
]


def warm_in_background() -> None:
    """Fill the terrain and road caches for every poste when the server starts (tiles only, never a position),
    so that the first Contre-expertise does not wait for slow public servers."""
    import threading

    from .db import connect

    def run():
        try:
            conn = connect()
            pts = [{"id": r["id"], "lat": r["lat"], "lon": r["lon"]} for r in
                   conn.execute("SELECT id, lat, lon FROM substations WHERE kind = 'poste' AND lat IS NOT NULL")]
            terrain.altitudes(pts)
            roads.access(pts)
        except Exception:  # noqa: BLE001 - best effort, the review reports what is missing
            pass
    if _cfg()["terrain_enabled"] or _cfg()["roads_enabled"]:
        threading.Thread(target=run, name="review-warm", daemon=True).start()


def _prefetch(t: datetime, focus: list) -> None:
    """Fetch the external sources in parallel threads and wait at most `external_budget_s`. A source not ready in
    time is reported as unavailable ("retrieval in progress") by the cache-only reads that follow; its download
    goes on in the background and fills the cache for the next review. Public servers can be very slow (Overpass)."""
    import threading
    import time

    jobs = [lambda: weather.load(), lambda: fire.context(t.date(), focus), lambda: terrain.altitudes(focus), lambda: roads.access(focus)]
    if 0 <= (t.date() - date.today()).days < FORECAST_DAYS:
        jobs.append(lambda: weather.forecast())

    def safe(job):
        def run():
            try:
                job()
            except Exception:  # noqa: BLE001 - the cache-only read reports the source as unavailable
                pass
        return run
    threads = [threading.Thread(target=safe(j), daemon=True, name="review-fetch") for j in jobs]
    for th in threads:
        th.start()
    deadline = time.monotonic() + _cfg()["external_budget_s"]
    for th in threads:
        th.join(max(0.0, deadline - time.monotonic()))


# ---------- entry point ----------
def review(conn, t: datetime, out: list, name: str = "Stratégie") -> dict:
    base = full_state(conn, t, out, use_measured=False)
    ref = full_state(conn, t, [], use_measured=False)
    names = {x["id"]: x["name"] for x in base["lines"] + base["substations"]}
    subs = {s["id"]: s for s in base["substations"]}

    tests, findings = stress_tests(conn, t, out, base)
    held = {x["id"] for x in tests if x["holds"]}

    # lines and postes the study relies on: changed by the strategy, carrying more flow, loaded or overloaded
    ref_status = {l["id"]: l["status"] for l in ref["lines"]}
    changed = {l["id"] for l in base["lines"] if l["status"] != ref_status.get(l["id"], l["status"])}
    relevant = changed | {fc["line_id"] for fc in flow_changes(ref, base, top=10)} | \
        {l["id"] for l in base["lines"] if (l.get("loading_pct") or 0) >= _cfg()["high_loading_pct"]}
    model_info, f2 = model_vs_measured(conn, t, relevant)
    findings += f2
    findings += n1_findings(base, ref, t)
    findings += hta_findings(base, t)
    findings += assumptions(base, out, names, held, relevant, t)
    works, f4 = overlap_findings(conn, t, out, base, names)
    findings += f4

    lines = {l["id"]: l for l in base["lines"]}
    focus_ids = {e for lid in changed for e in (lines[lid]["from_id"], lines[lid]["to_id"])}
    focus_ids |= {o.split(":")[1] for o in out if o.startswith(("BUS:", "TR:"))}
    critical = {s["id"] for s in base["substations"] if s.get("security") in ("non_alimente", "n1_fragile")}
    critical |= {o.split(":")[1] for o in out if o.startswith(("BUS:", "TR:"))}
    critical |= {e for lid in changed if lines[lid]["status"] in ("consignee", "defaut") for e in (lines[lid]["from_id"], lines[lid]["to_id"])}
    focus_ids |= critical
    focus = [subs[i] for i in sorted(focus_ids) if i in subs and subs[i]["kind"] == "poste" and subs[i]["active"]]

    _prefetch(t, focus)                     # external sources in parallel, within a time budget
    weather_block, f5, obs, sources = weather_findings(t, focus, fetch=False)
    findings += f5
    fire_src, f6, obs6 = fire_findings(t, focus, fetch=False)
    findings += f6
    f7, obs7, src7 = access_findings(t, focus, critical, fetch=False)
    findings += f7
    observations = obs + obs6 + obs7
    sources += [fire_src] + src7
    internal = [
        {"name": "Base réseau de l'application", "status": "ok", "used_for": "postes, lignes, programme de travaux", "internal": True},
        {"name": "Base des transits mesurés", "status": "ok" if model_info else "sans mesure comparable",
         "used_for": "confrontation modèle / mesures", "internal": True},
    ]

    findings.sort(key=lambda f: (KIND_ORDER[f["kind"]], SEV_ORDER[f["severity"]]))
    sm, sm_ref = summary(base), summary(ref)
    ok = [s for s in sources if s["status"] in ("ok", "cache")]
    ko = [s for s in sources if s["status"].startswith(("indisponible", "partielle")) or s["status"].startswith("sans donnée")]
    return {
        "strategy": {"name": name, "out": list(out), "changes": [_label(o, names) for o in out]},
        "at": base["at"], "is_forecast": base["is_forecast"],
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "data_version": _data_version(conn),
        "study": {k: v for k, v in sm.items() if not k.startswith("_")},
        "reference": {k: v for k, v in sm_ref.items() if not k.startswith("_")},
        "focus": [{"id": s["id"], "name": s["name"], "critical": s["id"] in critical} for s in focus],
        "works": works,
        "tests": tests, "model_check": model_info, "weather": weather_block, "findings": findings,
        "observations": observations,
        "sources": internal + sources,
        "summary": {"sources_ok": [s["name"] for s in ok], "sources_unavailable": [f"{s['name']} ({s['status']})" for s in ko],
                    "limitations": LIMITATIONS},
        "counts": {k: sum(1 for f in findings if f["kind"] == k) for k in KIND_ORDER},
    }
