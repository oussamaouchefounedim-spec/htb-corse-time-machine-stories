"""Simulation tab: "Proposer une stratégie" (graph search over manoeuvres) and the golden rule:
a simulation session never writes the network."""
from fastapi.testclient import TestClient

from app import loops, propose, scenarios
from app.db import connect
from app.main import app
from app.timeutil import parse_ts

client = TestClient(app)


def _p(at, out=()):
    return propose.propose(connect(), parse_ts(at), out)


def test_proposal_refeeds_a_poste_cut_by_works():
    r = _p("2027-04-20T10:00")                       # works cut P07
    assert r["ok"] and r["actions"] == ["CLOSE:BCL-P05-P07"] and r["out"] == ["CLOSE:BCL-P05-P07"]
    assert r["before"]["postes_non_alimentes"] == 1 and r["after"]["postes_non_alimentes"] == 0
    assert any(x.startswith("Réalimente") and "P07" in x for x in r["reasons"])
    assert r["name"] == "Proposition graphe"


def test_proposal_relieves_an_overload():
    r = _p("2028-02-08T10:00")                       # T2 – P18 overloaded during works
    assert r["ok"] and r["actions"] == ["CLOSE:BCL-P10-P12"]
    assert r["before"]["overloads"] == 1 and r["after"]["overloads"] == 0


def test_proposal_on_the_production_threshold_although_the_scores_tie():
    r = _p("2027-01-15T19:00")                       # no problem, local production above 280 MW
    assert r["ok"] and r["actions"] == ["CLOSE:BCL-P10-P12"]
    assert any("seuil de fermeture 280 MW" in x for x in r["reasons"])
    assert all(r["after"][k] <= r["before"][k] for k in scenarios.RANK_KEYS)


def test_no_proposal_when_nothing_improves():
    r = _p("2027-05-12T04:00")                       # quiet night: nothing to solve, no threshold reached
    assert not r["ok"] and r["actions"] == [] and r["after"] is None
    assert r["reasons"][0].startswith("Pas de proposition")


def test_proposal_closes_again_a_simulated_opening_and_never_adds_a_line():
    conn = connect()
    n_lines = conn.execute("SELECT COUNT(*) FROM lines").fetchone()[0]
    r = _p("2027-05-12T10:00", ["L-P03-P04", "L-P04-P05"])      # the simulation cuts P04
    assert r["before"]["postes_non_alimentes"] >= 1
    assert r["ok"] and r["removed"] and set(r["removed"]) <= {"L-P03-P04", "L-P04-P05"}
    assert r["after"]["postes_non_alimentes"] < r["before"]["postes_non_alimentes"]
    assert all(x.startswith("CLOSE:") or x in ("L-P03-P04", "L-P04-P05") for x in r["out"])
    assert conn.execute("SELECT COUNT(*) FROM lines").fetchone()[0] == n_lines


def test_the_hta_deficit_counts_in_the_scenario_ranking():
    res = scenarios.compare(connect(), parse_ts("2027-04-20T10:00"), [{"id": "a", "name": "A", "out": ["CLOSE:BCL-P05-P07"]}])
    assert res["reference"]["hta_deficit_mw"] == 2.0          # P07: 18 MW to take over, 16 MW in summer
    assert res["scenarios"][0]["summary"]["hta_deficit_mw"] == 0


def test_a_simulation_session_writes_nothing():
    """Golden rule: state with `out`, scenario comparison, bouclage suggestions and proposals are read only."""
    conn = connect()
    tables = ("substations", "lines", "line_events", "import_batches")
    count = lambda: {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in tables}
    before = count()
    at, out = "2027-04-20T10:00", ["L-P03-P04", "BUS:P10", "CLOSE:BCL-P05-P07"]
    assert client.get("/api/state", params={"at": at, "out": ",".join(out)}).status_code == 200
    assert client.get("/api/loops/suggest", params={"at": at, "out": ",".join(out)}).status_code == 200
    assert client.post("/api/scenarios/compare", json={"at": at, "scenarios": [{"id": "a", "name": "A", "out": out}]}).status_code == 200
    r = client.post("/api/strategies/propose", json={"at": at, "out": out[:1]})
    assert r.status_code == 200 and "ok" in r.json()
    loops.suggest(conn, parse_ts(at), out)
    assert count() == before


def test_propose_api_limits():
    assert client.post("/api/strategies/propose", json={"at": "2027-04-20T10:00", "out": ["x"] * 101}).status_code == 422
    assert client.post("/api/strategies/propose", json={"at": "pas une date"}).status_code == 400
