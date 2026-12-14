"""Graph analysis of a network state: what is fed, what is N-1 secure, which lines are critical.

N-1 security of a substation = number of edge-disjoint paths from any active source
(plant, hydro, interconnection) to it, computed as a max-flow from a super-source.
  0 -> non_alimente (islanded), 1 -> n1_fragile (one more fault = blackout), >=2 -> securise.
This is a topological indicator only (no load flow / thermal limits) - see docs for the roadmap.
"""
import networkx as nx

from .state import IN_SERVICE

SUPER = "__SOURCES__"
CONSUMER_KINDS = {"poste"}


def _graph(state: dict, exclude=frozenset()) -> nx.DiGraph:
    g = nx.DiGraph()
    g.add_node(SUPER)
    for s in state["substations"]:
        if s["active"]:
            g.add_node(s["id"])
            if s["is_source"]:
                g.add_edge(SUPER, s["id"], capacity=10**6)
    for line in state["lines"]:
        if line["status"] not in IN_SERVICE or line["id"] in exclude:
            continue
        for u, v in ((line["from_id"], line["to_id"]), (line["to_id"], line["from_id"])):
            if g.has_edge(u, v):
                g[u][v]["capacity"] += 1
            else:
                g.add_edge(u, v, capacity=1)
    return g


def _reachable(g: nx.DiGraph) -> set:
    return nx.descendants(g, SUPER)


def analyse(state: dict, critical: bool = True) -> dict:
    g = _graph(state)
    postes = [s for s in state["substations"] if s["active"] and s["kind"] in CONSUMER_KINDS]
    reach = _reachable(g)

    for s in state["substations"]:
        s["security"], s["paths"] = None, None
    for p in postes:
        k = nx.maximum_flow_value(g, SUPER, p["id"]) if p["id"] in reach else 0
        p["paths"] = int(min(k, 99))
        p["security"] = "non_alimente" if k == 0 else ("n1_fragile" if k == 1 else "securise")

    critical_lines = []
    if critical:
        for line in state["lines"]:
            if line["status"] not in IN_SERVICE:
                continue
            r = _reachable(_graph(state, exclude={line["id"]}))
            lost = [p["id"] for p in postes if p["id"] in reach and p["id"] not in r]
            if lost:
                critical_lines.append({"line_id": line["id"], "name": line["name"], "impacted": lost})
        critical_lines.sort(key=lambda c: -len(c["impacted"]))

    # Import capacity: per interconnection system, the best in-service cable counts.
    groups: dict = {}
    for line in state["lines"]:
        if line.get("link_group") and line["status"] in IN_SERVICE:
            groups[line["link_group"]] = max(groups.get(line["link_group"], 0), line["usable_mw"] or 0)
    import_mw = sum(groups.values())
    local_mw = sum(s["source_mw"] for s in state["substations"] if s["is_source"] and s["kind"] != "interconnexion")

    # bouclages (open in normal operation) are not counted: an open bouclage is not an outage
    existing = [l for l in state["lines"] if l["status"] not in ("projet", "deposee") and not l.get("normally_open")]
    out = [l for l in existing if l["status"] not in IN_SERVICE]
    n_sec = sum(1 for p in postes if p["security"] == "securise")
    n_frag = sum(1 for p in postes if p["security"] == "n1_fragile")
    n_off = sum(1 for p in postes if p["security"] == "non_alimente")

    alerts = []
    for p in postes:
        if p["security"] == "non_alimente":
            alerts.append({"level": "critique", "message": f"{p['name']} n'est plus alimenté", "ids": [p["id"]]})
    for p in postes:
        if p["security"] == "n1_fragile":
            alerts.append({"level": "alerte", "message": f"{p['name']} : un seul chemin d'alimentation (N-1 non garanti)", "ids": [p["id"]]})
    if import_mw == 0:
        alerts.append({"level": "alerte", "message": "Aucune interconnexion disponible : la Corse fonctionne en île isolée", "ids": []})
    for l in out:
        if l["status"] == "defaut":
            alerts.append({"level": "info", "message": f"Défaut sur {l['name']}", "ids": [l["id"]]})

    return {
        "kpis": {
            "lines_existing": len(existing),
            "lines_in_service": len(existing) - len(out),
            "lines_degraded": sum(1 for l in existing if l["status"] == "degrade"),
            "lines_out": len(out),
            "km_out": round(sum(l["length_km"] or 0 for l in out), 1),
            "postes": len(postes),
            "postes_securises": n_sec,
            "postes_fragiles": n_frag,
            "postes_non_alimentes": n_off,
            "robustesse": round(100 * n_sec / len(postes)) if postes else 0,
            "import_mw": import_mw,
            "local_mw": local_mw,
        },
        "critical_lines": critical_lines,
        "alerts": alerts,
    }
