"""Transit estimate on every line: DC load flow (pure Python, no numpy needed).

Model (deliberately simple, documented in docs/LIMITES.md):
- load of each poste = peak load (load_mw) x hour profile x month profile (config "analysis");
  when the dataset gives a weekly load (EDF workbook: evening peak Q80 of the ISO week), that value
  applies continuously to every day and hour of the week (business rule, analysis.weekly_load_continuous;
  set it to false to apply the hour profile)
- a poste whose transformers are partly opened can only deliver the remaining transformer power
- each energised island of the network is balanced on its own:
  imports first (per interconnection group, the best in-service cable), then local plants in
  proportion to their capacity; if supply < demand the missing power is "not supplied" (shed)
- DC approximation: flow on a line = (theta_from - theta_to) / X, with X = reactance_ohm_per_km x length
Measured transits from another database (see transits.py) override the estimate when available.
"""
from collections import defaultdict
from datetime import datetime
from math import isfinite

from .config import settings
from .state import IN_SERVICE


def load_factor(t: datetime) -> float:
    a = settings()["analysis"]
    return a["hour_profile"][t.hour] * a["month_profile"][t.month - 1]


def _solve(a: list, b: list) -> list:
    """Solve a dense linear system; reject invalid or singular systems instead of returning a fake result."""
    n = len(b)
    if len(a) != n or any(len(row) != n for row in a):
        raise ValueError("La matrice du flux DC doit être carrée et correspondre au second membre")
    if n == 0:
        return []
    try:
        matrix = [[float(value) for value in row] for row in a]
        rhs = [float(value) for value in b]
    except (TypeError, ValueError, OverflowError) as e:
        raise ValueError("La matrice du flux DC contient une valeur non numérique") from e
    if any(not isfinite(value) for row in matrix for value in row) or any(not isfinite(value) for value in rhs):
        raise ValueError("La matrice du flux DC contient une valeur non finie")

    scale = max(abs(value) for row in matrix for value in row)
    if scale == 0:
        raise ValueError("La matrice du flux DC est singulière")
    tolerance = scale * n * 1e-12
    m = [row + [rhs[i]] for i, row in enumerate(matrix)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[piv][col]) <= tolerance:
            raise ValueError("La matrice du flux DC est singulière ou mal conditionnée")
        m[col], m[piv] = m[piv], m[col]
        for r in range(col + 1, n):
            f = m[r][col] / m[col][col]
            if f:
                for c in range(col, n + 1):
                    m[r][c] -= f * m[col][c]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        if abs(m[r][r]) <= tolerance:
            raise ValueError("La matrice du flux DC est singulière ou mal conditionnée")
        x[r] = (m[r][n] - sum(m[r][c] * x[c] for c in range(r + 1, n))) / m[r][r]
    if any(not isfinite(value) for value in x):
        raise ValueError("La solution du flux DC contient une valeur non finie")

    for row, expected in zip(matrix, rhs):
        actual = sum(value * result for value, result in zip(row, x))
        if not isfinite(actual):
            raise ValueError("La solution du flux DC ne peut pas être validée numériquement")
        residual = abs(actual - expected)
        reference = max(abs(expected), sum(abs(value * result) for value, result in zip(row, x)))
        if residual > reference * 1e-9:
            raise ValueError("La solution du flux DC échoue au contrôle du résidu")
    return x


def _components(nodes, lines):
    adj = defaultdict(set)
    for l in lines:
        adj[l["from_id"]].add(l["to_id"])
        adj[l["to_id"]].add(l["from_id"])
    seen, comps = set(), []
    for n in nodes:
        if n in seen:
            continue
        stack, comp = [n], []
        seen.add(n)
        while stack:
            u = stack.pop()
            comp.append(u)
            for v in adj[u]:
                if v not in seen:
                    seen.add(v)
                    stack.append(v)
        comps.append(comp)
    return comps


def line_x_ohm(line: dict, x_km_default: float | None = None) -> float:
    """Reactance of a line (ohm). A per-line value wins; otherwise the global Ω/km × length."""
    x_km = line.get("reactance_ohm_per_km")
    if x_km is None:
        x_km = x_km_default if x_km_default is not None else settings()["analysis"]["reactance_ohm_per_km"]
    return max(float(x_km) * (line.get("length_km") or 1), 1e-3)


def compute_flows(state: dict, t: datetime) -> dict:
    x_km = settings()["analysis"]["reactance_ohm_per_km"]
    f = load_factor(t)
    subs = {s["id"]: s for s in state["substations"] if s["active"]}
    lines = [l for l in state["lines"] if l["status"] in IN_SERVICE and l["from_id"] in subs and l["to_id"] in subs]
    a = settings()["analysis"]
    weekly_f = 1.0 if a.get("weekly_load_continuous", True) else a["hour_profile"][t.hour]
    load = {sid: (s.get("load_mw") or 0) * (weekly_f if s.get("weekly_load") else f) for sid, s in subs.items()}
    # what the poste can deliver: limited by its transformers still in service (None = no limit)
    deliver = {sid: min(load[sid], s["transfo_cap_mw"]) if s.get("transfo_cap_mw") is not None else load[sid]
               for sid, s in subs.items()}
    gen = {sid: 0.0 for sid in subs}
    served = dict(deliver)
    deficits = []

    dispatch = settings()["analysis"].get("import_dispatch_pct", 85) / 100
    # import capacity per node: interconnection groups share one tap limit (best in-service cable)
    group_cap, group_nodes = defaultdict(float), defaultdict(list)
    for l in lines:
        ext = l["to_id"] if subs[l["to_id"]]["kind"] == "interconnexion" else (
            l["from_id"] if subs[l["from_id"]]["kind"] == "interconnexion" else None)
        if ext and l.get("link_group"):
            group_cap[l["link_group"]] = max(group_cap[l["link_group"]], l["usable_mw"] * dispatch)
            group_nodes[l["link_group"]].append(ext)

    flows = {}
    for comp in _components(list(subs), lines):
        cset = set(comp)
        demand = sum(deliver[n] for n in comp)
        sources = [n for n in comp if subs[n]["is_source"]]
        if demand <= 0:
            continue
        if not sources:
            for n in comp:
                served[n] = 0.0
            continue
        imp_nodes = {}
        for g, nodes in group_nodes.items():
            inside = [n for n in set(nodes) if n in cset and subs[n]["is_source"]]
            for n in inside:
                imp_nodes[n] = imp_nodes.get(n, 0) + group_cap[g] / len(inside)
        imp_total = min(sum(imp_nodes.values()), demand)
        for n, cap in imp_nodes.items():
            gen[n] = imp_total * cap / sum(imp_nodes.values())
        local = [n for n in sources if subs[n]["kind"] != "interconnexion"]
        local_cap = sum(subs[n]["source_mw"] for n in local)
        rest = demand - imp_total
        if rest > local_cap:
            deficit = rest - local_cap
            deficits.append({"nodes": comp, "deficit_mw": round(deficit, 1)})
            ratio = (demand - deficit) / demand
            for n in comp:
                served[n] = deliver[n] * ratio
            rest = local_cap
        for n in local:
            gen[n] = rest * subs[n]["source_mw"] / local_cap if local_cap else 0

        # DC load flow on this island
        clines = [l for l in lines if l["from_id"] in cset]
        idx = {n: i for i, n in enumerate(comp)}
        slack = sources[0]
        size = len(comp)
        bmat = [[0.0] * size for _ in range(size)]
        for l in clines:
            b = 1.0 / line_x_ohm(l, x_km)
            i, j = idx[l["from_id"]], idx[l["to_id"]]
            bmat[i][i] += b; bmat[j][j] += b
            bmat[i][j] -= b; bmat[j][i] -= b
        keep = [n for n in comp if n != slack]
        a = [[bmat[idx[r]][idx[c]] for c in keep] for r in keep]
        p = [gen[n] - served[n] for n in keep]
        theta = dict(zip(keep, _solve(a, p))) if keep else {}
        theta[slack] = 0.0
        for l in clines:
            b = 1.0 / line_x_ohm(l, x_km)
            flows[l["id"]] = (theta[l["from_id"]] - theta[l["to_id"]]) * b

    return {
        "load_factor": round(f, 3),
        "lines": {lid: round(mw, 1) for lid, mw in flows.items()},
        "substations": {sid: {"load_mw": round(load[sid], 1), "served_mw": round(served[sid], 1),
                              "gen_mw": round(gen[sid], 1)} for sid in subs},
        "deficits": deficits,
    }
