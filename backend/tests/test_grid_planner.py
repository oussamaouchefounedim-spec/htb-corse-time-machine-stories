"""Connection planner: read-only suggestions, apply revalidates, never used by Simulation."""
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.timeutil import parse_ts

PWD = "right-password"


def admin():
    from os import environ
    environ["HTB_ADMIN_PASSWORD"] = PWD
    c = TestClient(app)
    assert c.post("/api/auth/login", json={"role": "admin", "password": PWD}).status_code == 200
    return c


def _isolated(c):
    """A 25 MW source poste between P01 and P02, unfed until connected."""
    r = c.post("/api/admin/substations", json={
        "name": "Poste isolé test", "kind": "poste", "lat": 42.70, "lon": 9.37, "load_mw": 25,
    })
    assert r.status_code == 200, r.text
    return r.json()


def test_isolated_poste_gets_options_best_is_securise_double(monkeypatch):
    from app import grid_planner
    monkeypatch.setattr(grid_planner, "TOP", 20)
    c = admin()
    p = _isolated(c)
    try:
        n_lines = connect().execute("SELECT COUNT(*) FROM lines").fetchone()[0]
        n_subs = connect().execute("SELECT COUNT(*) FROM substations").fetchone()[0]
        r = c.post(f"/api/admin/substations/{p['id']}/suggest-connection", params={"at": "2026-12-09T12:00"})
        assert r.status_code == 200, r.text
        body = r.json()
        assert connect().execute("SELECT COUNT(*) FROM lines").fetchone()[0] == n_lines
        assert connect().execute("SELECT COUNT(*) FROM substations").fetchone()[0] == n_subs
        assert body["counts_unchanged"] is True
        assert body["options"], "an isolated poste near two live neighbours must get options"
        best = body["options"][0]
        assert best["securise"] is True
        assert best["paths"] >= 2
        assert len(best["create"]) == 2
        assert best["kind"] == "double"
        assert all(o["n1_fragile"] and o["paths"] == 1 for o in body["options"] if o["kind"] == "antenna")
    finally:
        c.delete(f"/api/admin/substations/{p['id']}")


def test_cut_in_decommissions_the_bridged_line(monkeypatch):
    from app import grid_planner
    monkeypatch.setattr(grid_planner, "TOP", 20)
    c = admin()
    p = _isolated(c)
    try:
        r = c.post(f"/api/admin/substations/{p['id']}/suggest-connection")
        assert r.status_code == 200, r.text
        cuts = [o for o in r.json()["options"] if o["kind"] == "cut_in"]
        assert cuts, "cut-in of a nearby live line should be proposed"
        assert any(d["id"] == "L-P01-P02" for d in cuts[0]["decommission"])
        assert len(cuts[0]["create"]) == 2
    finally:
        c.delete(f"/api/admin/substations/{p['id']}")


def test_ranking_is_deterministic():
    c = admin()
    p = _isolated(c)
    try:
        ra = c.post(f"/api/admin/substations/{p['id']}/suggest-connection")
        rb = c.post(f"/api/admin/substations/{p['id']}/suggest-connection")
        assert ra.status_code == rb.status_code == 200, ra.text + rb.text
        a, b = ra.json()["options"], rb.json()["options"]
        assert [o["kind"] for o in a] == [o["kind"] for o in b]
        assert [[x["from_id"] + x["to_id"] for x in o["create"]] for o in a] == [
            [x["from_id"] + x["to_id"] for x in o["create"]] for o in b]
    finally:
        c.delete(f"/api/admin/substations/{p['id']}")


def test_apply_revalidates_and_refuses_a_tampered_option():
    c = admin()
    p = _isolated(c)
    created_ids = []
    try:
        r = c.post(f"/api/admin/substations/{p['id']}/suggest-connection")
        assert r.status_code == 200, r.text
        opts = r.json()["options"]
        assert opts
        best = opts[0]
        bad = {**best, "create": [{**best["create"][0], "from_id": "P19", "to_id": "P19"}]}
        assert c.post(f"/api/admin/substations/{p['id']}/apply-connection", json=bad).status_code == 409
        n_before = connect().execute("SELECT COUNT(*) FROM lines").fetchone()[0]
        ok = c.post(f"/api/admin/substations/{p['id']}/apply-connection", json=best)
        assert ok.status_code == 200, ok.text
        created_ids = [x["id"] for x in ok.json()["created"]]
        assert connect().execute("SELECT COUNT(*) FROM lines").fetchone()[0] == n_before + len(best["create"])
        from app.service import full_state
        st = full_state(connect(), parse_ts("2026-12-09T12:00"))
        sub = next(s for s in st["substations"] if s["id"] == p["id"])
        assert sub["security"] == "securise"
    finally:
        for lid in created_ids:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")
