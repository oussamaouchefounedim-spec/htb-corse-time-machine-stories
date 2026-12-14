"""Admin Dashboard: dated substations (and later lines). Simulation never writes these tables."""
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.service import full_state
from app.timeutil import parse_ts

PWD = "right-password"


def admin():
    from os import environ
    environ["HTB_ADMIN_PASSWORD"] = PWD
    c = TestClient(app)
    r = c.post("/api/auth/login", json={"role": "admin", "password": PWD})
    assert r.status_code == 200, r.text
    return c


def test_create_each_kind_gets_a_prefixed_id():
    c = admin()
    specs = [
        ("poste", {"load_mw": 25}, "P"),
        ("centrale", {"source_mw": 40}, "T"),
        ("hydro", {"source_mw": 12}, "H"),
        ("interconnexion", {"source_mw": 50, "voltage_kv": 150}, "X"),
    ]
    created = []
    for kind, extra, prefix in specs:
        r = c.post("/api/admin/substations", json={
            "name": f"Test {kind}", "kind": kind, "lat": 42.1, "lon": 9.1, **extra,
        })
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["id"].startswith(prefix) and body["kind"] == kind
        created.append(body["id"])
    # auto ids do not collide with the demo P01–P19 / T1–T3 / H1–H5 / X1–X3
    assert "P01" not in created and "T1" not in created
    for sid in created:
        assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_unknown_kind_is_400():
    r = admin().post("/api/admin/substations", json={
        "name": "X", "kind": "eolien", "lat": 42.1, "lon": 9.1, "load_mw": 1,
    })
    assert r.status_code == 400


def test_delete_existing_poste_with_lines_is_409():
    r = admin().delete("/api/admin/substations/P01")
    assert r.status_code == 409
    assert "Déposer" in r.json()["detail"]


def test_delete_poste_explains_which_lines_must_be_removed_first():
    c = admin()
    p = _new_poste(c, "Poste à retirer")
    line = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"], "name": "Ligne de test"}).json()
    r = c.delete(f"/api/admin/substations/{p['id']}")
    assert r.status_code == 409
    assert "Ligne de test" in r.json()["detail"]
    assert c.delete(f"/api/admin/lines/{line['id']}").status_code == 200
    assert c.delete(f"/api/admin/substations/{p['id']}").status_code == 200


def test_delete_poste_preserves_weekly_loads_through_undo_redo():
    c = admin()
    p = _new_poste(c, "Poste avec charges")
    conn = connect()
    conn.executemany(
        "INSERT INTO substation_load_weekly (substation_id, week, load_mw) VALUES (?,?,?)",
        [(p["id"], 10, 12.5), (p["id"], 11, 13.0)],
    )
    conn.commit()
    conn.close()

    assert c.delete(f"/api/admin/substations/{p['id']}").status_code == 200
    assert c.post("/api/admin/undo").status_code == 200
    conn = connect()
    assert conn.execute("SELECT 1 FROM substations WHERE id=?", (p["id"],)).fetchone()
    assert [(r["week"], r["load_mw"]) for r in conn.execute(
        "SELECT week, load_mw FROM substation_load_weekly WHERE substation_id=? ORDER BY week", (p["id"],)
    )] == [(10, 12.5), (11, 13.0)]
    conn.close()

    assert c.post("/api/admin/redo").status_code == 200
    conn = connect()
    assert conn.execute("SELECT 1 FROM substations WHERE id=?", (p["id"],)).fetchone() is None
    assert conn.execute("SELECT 1 FROM substation_load_weekly WHERE substation_id=?", (p["id"],)).fetchone() is None
    conn.close()


def test_decommission_keeps_history_on_the_time_machine():
    c = admin()
    r = c.post("/api/admin/substations", json={
        "name": "Poste temporaire", "kind": "poste", "lat": 42.2, "lon": 9.0, "load_mw": 10,
        "commissioned_at": "2026-01-01T00:00",
    })
    sid = r.json()["id"]
    assert c.post(f"/api/admin/substations/{sid}/decommission", json={"at": "2027-06-01T00:00"}).status_code == 200
    before = full_state(connect(), parse_ts("2026-06-01T12:00"))
    after = full_state(connect(), parse_ts("2027-07-01T12:00"))
    b = next(s for s in before["substations"] if s["id"] == sid)
    a = next(s for s in after["substations"] if s["id"] == sid)
    assert b["active"] is True
    assert a["active"] is False
    audits = connect().execute("SELECT action FROM admin_audit WHERE asset_id=?", (sid,)).fetchall()
    assert {row[0] for row in audits} >= {"create_substation", "decommission_substation"}
    # no line: physical delete still allowed
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_future_commissioning_is_projet_then_in_service():
    c = admin()
    r = c.post("/api/admin/substations", json={
        "name": "Poste projet", "kind": "poste", "lat": 42.25, "lon": 9.05, "load_mw": 8,
        "commissioned_at": "2028-01-01T00:00",
    })
    sid = r.json()["id"]
    st = full_state(connect(), parse_ts("2027-06-01T12:00"))
    assert next(s for s in st["substations"] if s["id"] == sid)["active"] is False
    st = full_state(connect(), parse_ts("2028-06-01T12:00"))
    s = next(x for x in st["substations"] if x["id"] == sid)
    assert s["active"] is True and s["security"] == "non_alimente"
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_patch_moves_the_poste():
    c = admin()
    sid = c.post("/api/admin/substations", json={
        "name": "Poste mobile", "kind": "poste", "lat": 42.1, "lon": 9.1, "load_mw": 5,
    }).json()["id"]
    r = c.patch(f"/api/admin/substations/{sid}", json={
        "lat": 42.3, "lon": 9.2, "name": "Poste déplacé", "load_mw": 7.5,
        "voltage_kv": 90, "backup_winter_mw": 5.0,
    })
    assert r.status_code == 200
    assert (r.json()["lat"], r.json()["lon"], r.json()["name"]) == (42.3, 9.2, "Poste déplacé")
    assert (r.json()["load_mw"], r.json()["voltage_kv"], r.json()["backup_winter_mw"]) == (7.5, 90, 5.0)
    assert c.delete(f"/api/admin/substations/{sid}").status_code == 200


def test_anonymous_cannot_create_a_poste(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", PWD)
    r = TestClient(app).post("/api/admin/substations", json={
        "name": "X", "kind": "poste", "lat": 42.1, "lon": 9.1, "load_mw": 1,
    })
    assert r.status_code == 401


def _new_poste(c, name="Poste isolé", **extra):
    r = c.post("/api/admin/substations", json={
        "name": name, "kind": "poste", "lat": 42.15, "lon": 9.12, "load_mw": 6, **extra,
    })
    assert r.status_code == 200, r.text
    return r.json()


def test_unknown_cable_type_is_400():
    r = admin().post("/api/admin/lines", json={"from_id": "P01", "to_id": "P02", "tech": "fibre"})
    assert r.status_code == 400
    assert "câble" in r.json()["detail"].lower() or "type" in r.json()["detail"].lower()


def test_each_cable_type_is_stored():
    c = admin()
    p = _new_poste(c, "Poste câbles")
    lids = []
    try:
        for tech in ("aerien", "souterrain", "sous-marin", "hvdc"):
            r = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"], "tech": tech})
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["tech"] == tech
            lids.append(body["id"])
        hvdc = dict(connect().execute("SELECT tech, voltage_kv FROM lines WHERE id=?", (lids[-1],)).fetchone())
        assert hvdc["tech"] == "hvdc" and hvdc["voltage_kv"] in (150, 200)
    finally:
        for lid in lids:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")


def test_line_from_equals_to_is_400():
    r = admin().post("/api/admin/lines", json={"from_id": "P01", "to_id": "P01"})
    assert r.status_code == 400
    assert "distinctes" in r.json()["detail"]


def test_line_unknown_poste_is_400():
    r = admin().post("/api/admin/lines", json={"from_id": "P01", "to_id": "INCONNU"})
    assert r.status_code == 400
    assert "inconnu" in r.json()["detail"].lower()


def test_delete_line_with_history_is_409():
    r = admin().delete("/api/admin/lines/L-P01-P02")
    assert r.status_code == 409
    assert "Déposer" in r.json()["detail"]


def test_dashboard_created_line_with_history_deletes_and_restores_with_undo_redo():
    c = admin()
    p = _new_poste(c, "Poste relié")
    line = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"], "name": "Ligne créée"}).json()
    conn = connect()
    conn.execute(
        "INSERT INTO line_events (line_id,start_ts,end_ts,status,cause,source,regime) VALUES (?,?,?,?,?,?,?)",
        (line["id"], "2026-02-01T00:00", "2026-02-02T00:00", "annotation", "note de test", "historique", "continu"),
    )
    conn.execute("INSERT INTO line_constraints (line_id,num,text) VALUES (?,?,?)", (line["id"], 1, "Consigne de test"))
    conn.commit()
    event_id = conn.execute("SELECT id FROM line_events WHERE line_id=?", (line["id"],)).fetchone()[0]
    conn.close()

    assert c.delete(f"/api/admin/lines/{line['id']}").status_code == 200
    conn = connect()
    assert conn.execute("SELECT 1 FROM lines WHERE id=?", (line["id"],)).fetchone() is None
    assert conn.execute("SELECT 1 FROM line_events WHERE id=?", (event_id,)).fetchone() is None
    conn.close()

    undone = c.post("/api/admin/undo")
    assert undone.status_code == 200, undone.text
    conn = connect()
    assert conn.execute("SELECT 1 FROM lines WHERE id=?", (line["id"],)).fetchone()
    assert conn.execute("SELECT cause FROM line_events WHERE id=?", (event_id,)).fetchone()[0] == "note de test"
    assert conn.execute("SELECT text FROM line_constraints WHERE line_id=?", (line["id"],)).fetchone()[0] == "Consigne de test"
    conn.close()

    redone = c.post("/api/admin/redo")
    assert redone.status_code == 200, redone.text
    conn = connect()
    assert conn.execute("SELECT 1 FROM lines WHERE id=?", (line["id"],)).fetchone() is None
    assert conn.execute("SELECT 1 FROM line_events WHERE id=?", (event_id,)).fetchone() is None
    conn.close()
    assert c.delete(f"/api/admin/substations/{p['id']}").status_code == 200


def test_create_line_writes_audit_and_second_circuit_gets_suffix():
    c = admin()
    p = _new_poste(c, "Poste relais")
    lids = []
    try:
        r1 = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"], "tech": "aerien"})
        assert r1.status_code == 200, r1.text
        assert r1.json()["id"] == f"L-P01-{p['id']}"
        lids.append(r1.json()["id"])
        r2 = c.post("/api/admin/lines", json={"from_id": "P01", "to_id": p["id"]})
        assert r2.json()["id"] == f"L-P01-{p['id']}-2"
        lids.append(r2.json()["id"])
        actions = {row[0] for row in connect().execute(
            "SELECT action FROM admin_audit WHERE asset_id=?", (lids[0],))}
        assert "create_line" in actions
    finally:
        for lid in lids:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")


def test_future_line_is_projet_then_in_service():
    c = admin()
    p = _new_poste(c, "Poste futur")
    lid = None
    try:
        r = c.post("/api/admin/lines", json={
            "from_id": "P01", "to_id": p["id"], "commissioned_at": "2028-06-01T00:00",
        })
        assert r.status_code == 200, r.text
        lid = r.json()["id"]
        before = full_state(connect(), parse_ts("2027-06-01T12:00"))
        after = full_state(connect(), parse_ts("2028-07-01T12:00"))
        assert next(l for l in before["lines"] if l["id"] == lid)["status"] == "projet"
        assert next(l for l in after["lines"] if l["id"] == lid)["status"] == "en_service"
    finally:
        if lid:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")


def test_decommission_line_keeps_history_on_the_time_machine():
    c = admin()
    p = _new_poste(c, "Poste à déposer", commissioned_at="2025-01-01T00:00")
    lid = None
    try:
        r = c.post("/api/admin/lines", json={
            "from_id": "P01", "to_id": p["id"], "commissioned_at": "2026-01-01T00:00",
        })
        assert r.status_code == 200, r.text
        lid = r.json()["id"]
        assert c.post(f"/api/admin/lines/{lid}/decommission", json={"at": "2027-06-01T00:00"}).status_code == 200
        before = full_state(connect(), parse_ts("2026-06-01T12:00"))
        after = full_state(connect(), parse_ts("2027-07-01T12:00"))
        assert next(l for l in before["lines"] if l["id"] == lid)["status"] == "en_service"
        assert next(l for l in after["lines"] if l["id"] == lid)["status"] == "deposee"
    finally:
        if lid:
            c.delete(f"/api/admin/lines/{lid}")
        c.delete(f"/api/admin/substations/{p['id']}")


def test_per_line_reactance_overrides_global_on_a_mesh():
    from app.flows import line_x_ohm
    assert line_x_ohm({"length_km": 10}, 0.4) == 4.0
    assert line_x_ohm({"length_km": 10, "reactance_ohm_per_km": 0.2}, 0.4) == 2.0
    conn = connect()
    t = parse_ts("2026-12-09T12:00")
    lid = "L-P01-P02"
    f0 = next(l for l in full_state(conn, t, use_measured=False, ignore_events=True)["lines"]
              if l["id"] == lid)["flow_mw"]
    conn.execute("UPDATE lines SET reactance_ohm_per_km=8 WHERE id=?", (lid,))
    conn.commit()
    try:
        f1 = next(l for l in full_state(conn, t, use_measured=False, ignore_events=True)["lines"]
                  if l["id"] == lid)["flow_mw"]
        assert f0 != f1
    finally:
        conn.execute("UPDATE lines SET reactance_ohm_per_km=NULL WHERE id=?", (lid,))
        conn.commit()
