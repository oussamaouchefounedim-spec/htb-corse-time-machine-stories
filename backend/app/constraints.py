"""Network constraints at an instant: everything the operator must see when lines are opened.

Built from the topology analysis (supply, N-1) and the transits (overloads, shed load).
Each constraint: {id, type, level (critique|alerte|info), title, message, line_ids, substation_ids,
                  values, details (list of extra lines of text)}

Backup ("secours") = takeover by the HTA (20 kV) network: when a poste is cut, or would be cut by
one more failure, part of its customers can be re-supplied through the 20 kV network from
neighbouring postes. Its weekly peak load is compared with the load that can be taken over in this
season (backup_mw, "reprise poste N-2" of the reference dataset). Example: 20 MW to supply, 15 MW
can be taken over -> 5 MW deficit, partial takeover.
Which postes provide the takeover is not in the data: we assume the nearest postes still supplied
(config analysis.hta_neighbours, hta_max_km) - to be confirmed by EDF.
"""
import math

from .config import settings
from .state import IN_SERVICE

LEVEL_ORDER = {"critique": 0, "alerte": 1, "info": 2}
MIN_DEFICIT_MW = 0.5   # below this, the backup is considered complete


def _c(ctype, level, title, message, lines=(), subs=(), details=(), **values):
    obj = (list(subs) + list(lines) + ["reseau"])[0]
    return {"id": f"{ctype}:{obj}", "type": ctype, "level": level, "title": title, "message": message,
            "line_ids": list(lines), "substation_ids": list(subs), "values": values, "details": list(details)}


def _km(a: dict, b: dict) -> float:
    dy = (a["lat"] - b["lat"]) * 111.0
    dx = (a["lon"] - b["lon"]) * 111.0 * math.cos(math.radians(a["lat"]))
    return math.hypot(dx, dy)


def hta_neighbours(s: dict, substations: list, exclude=frozenset()) -> list:
    """Nearest postes still supplied that can take over load through the 20 kV network."""
    cfg = settings()["analysis"]
    cand = [x for x in substations if x["id"] != s["id"] and x["id"] not in exclude and x["active"]
            and x["kind"] == "poste" and x.get("security") not in (None, "non_alimente")]
    cand = [x for x in cand if _km(s, x) <= cfg.get("hta_max_km", 40)]
    return [x["id"] for x in sorted(cand, key=lambda x: _km(s, x))[: cfg.get("hta_neighbours", 2)]]


def backup_check(s: dict, substations: list = (), exclude=frozenset()) -> dict | None:
    """Weekly peak of the poste vs what the HTA network can take over; None without backup data."""
    if s.get("backup_mw") is None:
        return None
    need = s.get("peak_load_mw") or 0
    deficit = max(0.0, need - s["backup_mw"])
    return {"need_mw": round(need, 1), "backup_mw": round(s["backup_mw"], 1), "deficit_mw": round(deficit, 1),
            "season": s.get("season"), "full": deficit < MIN_DEFICIT_MW,
            "hta_from": hta_neighbours(s, substations, exclude) if substations else []}


def _backup_text(b: dict) -> str:
    season = "hiver" if b["season"] == "hiver" else "été"
    via = f" depuis {', '.join(b['hta_from'])}" if b.get("hta_from") else ""
    if b["full"]:
        return (f"reprise totale par le réseau HTA (20 kV){via} : {b['need_mw']:.1f} MW à reprendre, "
                f"{b['backup_mw']:.1f} MW reprenables en {season}")
    return (f"reprise partielle par le réseau HTA (20 kV){via} : {b['need_mw']:.1f} MW à reprendre, "
            f"{b['backup_mw']:.1f} MW reprenables en {season} → déficit de {b['deficit_mw']:.1f} MW")


def build(state: dict, flows: dict) -> list:
    cfg = settings()["analysis"]
    over, high = cfg["overload_pct"], cfg["high_load_pct"]
    subs = {s["id"]: s for s in state["substations"]}
    names = {l["id"]: l["name"] for l in state["lines"]}
    # for each poste: the lines whose loss alone would cut it (second failure after the current outages)
    cut_by: dict = {}
    for c in state["analysis"].get("critical_lines", []):
        for p in c["impacted"]:
            cut_by.setdefault(p, []).append(c["line_id"])
    out = []

    for s in state["substations"]:
        if not s["active"] or s["kind"] != "poste":
            continue
        load, served = s.get("load_mw") or 0, s.get("served_mw") or 0
        # for a poste still supplied, the takeover would come from its neighbours except those it would lose with it
        lost_with = {p for c in state["analysis"].get("critical_lines", []) if s["id"] in c["impacted"] for p in c["impacted"]}
        b = backup_check(s, state["substations"], exclude=lost_with)
        s["backup"] = b
        if s.get("security") == "non_alimente":
            why = " (jeu de barres 90 kV consigné)" if s.get("bus_out") else ""
            out.append(_c("non_alimente", "critique", "Poste non alimenté",
                          f"{s['name']} n'est plus alimenté{why} : {load:.0f} MW coupés", subs=[s["id"]], load_mw=load))
            if b:
                out.append(_c("secours", "critique" if not b["full"] else "alerte",
                              "Reprise HTA partielle" if not b["full"] else "Reprise HTA totale",
                              f"{s['name']} : {_backup_text(b)}", subs=[s["id"]],
                              **{k: v for k, v in b.items() if k not in ("season", "hta_from")}))
        elif load - served > 0.5:
            why = ("transformateurs restants insuffisants" if s.get("transfo_cap_mw") is not None and load > s["transfo_cap_mw"]
                   else "production insuffisante")
            out.append(_c("delestage", "critique", "Délestage",
                          f"{s['name']} : {load - served:.0f} MW non desservis ({why})",
                          subs=[s["id"]], shed_mw=round(load - served, 1)))
        elif s.get("security") == "n1_fragile":
            lines = cut_by.get(s["id"], [])
            detail = [f"Si {names[l]} est perdue en plus, {s['name']} n'est plus alimenté." for l in lines]
            if b:
                detail.append("Si le poste est coupé : " + _backup_text(b) + ".")
            level = "critique" if b and not b["full"] else "alerte"
            out.append(_c("n1", level, "N-1 non garanti",
                          f"{s['name']} : un seul chemin d'alimentation"
                          + (f" – la perte de {' ou '.join(names[l] for l in lines[:2])} le couperait" if lines else ""),
                          lines=lines, subs=[s["id"]], details=detail,
                          **({"deficit_mw": b["deficit_mw"]} if b else {})))

    for l in state["lines"]:
        if l["status"] not in IN_SERVICE or l.get("loading_pct") is None:
            continue
        pct, mw = l["loading_pct"], abs(l["flow_mw"])
        if pct >= over:
            out.append(_c("surcharge", "critique", "Surcharge",
                          f"{l['name']} : {pct} % ({mw:.0f} MW pour {l['usable_mw']:.0f} MW admissibles)",
                          lines=[l["id"]], loading_pct=pct, flow_mw=mw))
        elif pct >= high:
            out.append(_c("charge_elevee", "alerte", "Charge élevée",
                          f"{l['name']} : {pct} % de sa capacité ({mw:.0f} MW)", lines=[l["id"]], loading_pct=pct, flow_mw=mw))

    for d in flows.get("deficits", []):
        out.append(_c("deficit", "critique", "Déficit de production",
                      f"Îlot de {len(d['nodes'])} ouvrages : il manque {d['deficit_mw']:.0f} MW de production",
                      subs=[n for n in d["nodes"] if subs[n]["kind"] == "poste"], deficit_mw=d["deficit_mw"]))

    has_interconnection = any(x["kind"] == "interconnexion" for x in state["substations"])
    if has_interconnection and state["analysis"]["kpis"]["import_mw"] == 0:
        out.append(_c("import", "alerte", "Aucune interconnexion",
                      "Aucune interconnexion disponible : le réseau fonctionne en île isolée"))

    for l in state["lines"]:
        if l["status"] == "degrade":
            out.append(_c("limitation", "info", "Ligne en état dégradé",
                          f"{l['name']} limitée à {l['limit_pct']:.0f} % ({l['usable_mw']:.0f} MW)"
                          + (f" – {l['event']['cause']}" if l.get("event") else ""), lines=[l["id"]], limit_pct=l["limit_pct"]))
        elif l["status"] == "defaut":
            out.append(_c("defaut", "info", "Défaut", f"Défaut sur {l['name']}"
                          + (f" – {l['event']['cause']}" if l.get("event") else ""), lines=[l["id"]]))
        if l["status"] in ("consignee", "defaut", "simulee") and l.get("constraint_texts"):
            out.append(_c("consigne", "info", "Contraintes liées à l'ouverture",
                          f"{l['name']} ouverte : {len(l['constraint_texts'])} contrainte(s) d'exploitation à respecter",
                          lines=[l["id"]], details=l["constraint_texts"]))
        if l.get("sim_closed"):
            out.append(_c("bouclage", "info", "Boucle fermée (simulation)",
                          f"{l['name']} fermée : le réseau est maillé par ce bouclage, normalement ouvert",
                          lines=[l["id"]]))
        for note in l.get("notes", []):
            out.append(_c("annotation", "info", "Annotation", f"{l['name']} : {note}", lines=[l["id"]]))

    out.sort(key=lambda c: LEVEL_ORDER[c["level"]])
    return out
