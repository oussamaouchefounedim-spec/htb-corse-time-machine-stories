"""Dashboard undo / redo: last write in admin_audit is inverted; a new write discards redo."""
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

PWD = "right-password"


def admin():
    from os import environ
    environ["HTB_ADMIN_PASSWORD"] = PWD
    c = TestClient(app)
    r = c.post("/api/auth/login", json={"role": "admin", "password": PWD})
    assert r.status_code == 200, r.text
    return c


def _poste(c, name="Poste undo"):
    r = c.post("/api/admin/substations", json={
        "name": name, "kind": "poste", "lat": 42.18, "lon": 9.11, "load_mw": 7,
    })
    assert r.status_code == 200, r.text
    return r.json()


def test_anonymous_cannot_undo():
    assert TestClient(app).post("/api/admin/undo").status_code == 401
    assert TestClient(app).get("/api/admin/history").status_code == 401


def test_undo_create_substation_then_redo():
    c = admin()
    p = _poste(c, "Poste à annuler")
    sid = p["id"]
    h = c.get("/api/admin/history").json()
    assert h["undo"]["action"] == "create_substation"
    assert "Poste à annuler" in h["undo"]["label"]
    assert c.post("/api/admin/undo").status_code == 200
    assert connect().execute("SELECT 1 FROM substations WHERE id=?", (sid,)).fetchone() is None
    assert c.get("/api/admin/history").json()["redo"]["action"] == "create_substation"
    assert c.post("/api/admin/redo").status_code == 200
    row = connect().execute("SELECT name, load_mw FROM substations WHERE id=?", (sid,)).fetchone()
    assert row["name"] == "Poste à annuler" and row["load_mw"] == 7
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_undo_patch_restores_previous_name():
    c = admin()
    p = _poste(c, "Avant")
    sid = p["id"]
    assert c.patch(f"/api/admin/substations/{sid}", json={"name": "Après"}).status_code == 200
    assert c.post("/api/admin/undo").status_code == 200
    assert connect().execute("SELECT name FROM substations WHERE id=?", (sid,)).fetchone()[0] == "Avant"
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_undo_decommission_clears_the_date():
    c = admin()
    p = _poste(c, "À déposer")
    sid = p["id"]
    assert c.post(f"/api/admin/substations/{sid}/decommission", json={"at": "2027-06-01T00:00"}).status_code == 200
    assert c.post("/api/admin/undo").status_code == 200
    assert connect().execute("SELECT decommissioned_at FROM substations WHERE id=?", (sid,)).fetchone()[0] is None
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_undo_delete_restores_the_poste():
    c = admin()
    p = _poste(c, "À restaurer")
    sid = p["id"]
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200
    assert c.post("/api/admin/undo").status_code == 200
    assert connect().execute("SELECT name FROM substations WHERE id=?", (sid,)).fetchone()[0] == "À restaurer"
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_undo_create_line():
    c = admin()
    p = _poste(c, "Relais undo")
    lid = None
    try:
        r = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"], "tech": "aerien"})
        assert r.status_code == 200, r.text
        lid = r.json()["id"]
        assert c.post("/api/admin/undo").status_code == 200
        assert connect().execute("SELECT 1 FROM lines WHERE id=?", (lid,)).fetchone() is None
        lid = None
    finally:
        if lid:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")


def test_new_write_discards_redo():
    c = admin()
    a = _poste(c, "A undo")
    assert c.post("/api/admin/undo").status_code == 200
    b = _poste(c, "B après undo")
    h = c.get("/api/admin/history").json()
    assert h["redo"] is None
    assert h["undo"]["action"] == "create_substation"
    assert c.delete(f"/api/admin/substations/{b['id']}").status_code == 200
    assert connect().execute("SELECT 1 FROM substations WHERE id=?", (a["id"],)).fetchone() is None
