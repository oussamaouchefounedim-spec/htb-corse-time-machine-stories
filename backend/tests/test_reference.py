"""Import of EDF's reference workbook, on a small synthetic workbook with the same layout
(EDF's file itself is not in the repository)."""
from datetime import datetime, timedelta

import pytest

from app.config import settings
from app.db import connect
from app.service import full_state
from app.timeutil import parse_ts


def _workbook(path):
    from openpyxl import Workbook
    wb = Workbook()
    wb.remove(wb.active)
    postes = [("Poste10", 42.0, 9.0), ("Poste11", 42.2, 9.1), ("Poste12", 42.1, 9.3), ("Poste13", 41.9, 9.2)]
    lines = ["Poste10-Poste11_A", "Poste10-Poste11_B", "Poste11-Poste12", "Poste10-Poste12", "Poste12-Poste13"]
    ws = wb.create_sheet("postes"); ws.append(["name", "Latitude", "Longitude"]); [ws.append(p) for p in postes]
    ws = wb.create_sheet("lignes"); ws.append(["name"]); [ws.append([n]) for n in lines]
    h0, p0 = datetime(2025, 1, 1), datetime(2027, 1, 1)
    for sheet, t0, value in (("lignes_dispo_histo", h0, 1), ("lignes_dispo_prev", p0, 1), ("lignes_puissance_histo", h0, 20.5)):
        ws = wb.create_sheet(sheet)
        ws.append(["timestamp"] + lines)
        for h in range(72):
            row = [value] * len(lines)
            if sheet == "lignes_dispo_histo" and 10 <= h < 14:
                row[2] = 0                                   # Poste11-Poste12 out 10:00 -> 14:00 on 1 Jan 2025
            if sheet == "lignes_dispo_prev" and 32 <= h <= 41:
                row[4] = 0                                   # Poste12-Poste13 out 2 Jan 2027 08:00 -> 17:00 included
            ws.append([t0 + timedelta(hours=h)] + row)
    ws = wb.create_sheet("evenements_prev")
    ws.append(["name", "outage_begin", "outage_end", "duration_h"])
    ws.append(["Poste12-Poste13", datetime(2027, 1, 2, 8), datetime(2027, 1, 2, 17), 10])
    ws = wb.create_sheet("contraintes_texte")
    ws.append(["line", "constraint number", "texte"])
    ws.append(["Poste12-Poste13", 1, "Consigne fictive 1"])
    ws = wb.create_sheet("contrainte_postes_antenne")
    ws.append(["Pointe Soir Q80", None, None, None])
    ws.append(["Preprise poste N-2 limite hiver", 12, 9, 5])
    ws.append(["Preprise poste N-2 limite été", 11, 8, 4])
    ws.append([None, "Poste11", "Poste12", "Poste13"])
    for w in range(1, 53):
        ws.append([w, 15.0, 10.0, 6.0])
    wb.save(path)


@pytest.fixture
def reference_db(tmp_path, monkeypatch):
    import import_reference
    import seed
    path = tmp_path / "ref.xlsx"
    _workbook(path)
    monkeypatch.setitem(settings()["reference"], "sources", {"Poste10": {"kind": "centrale", "source_mw": 100}})
    monkeypatch.setitem(settings()["reference"], "bouclages", [])   # the real list names postes of EDF's workbook
    report = import_reference.main(path)
    yield report
    seed.main("demo")   # the other tests use the demo dataset


def test_reference_workbook_import(reference_db):
    rep = reference_db
    assert rep["postes"] == 4 and rep["lignes"] == 5 and rep["historique"] == 1 and rep["previsionnel"] == 1
    assert rep["warnings"] == []          # end hour included: events and hourly table agree
    conn = connect()
    ev = conn.execute("SELECT start_ts, end_ts FROM line_events WHERE source='previsionnel'").fetchone()
    assert tuple(ev) == ("2027-01-02T08:00", "2027-01-02T18:00")
    lines = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM lines")}
    assert lines["Poste10-Poste11_A"]["geometry"] != lines["Poste10-Poste11_B"]["geometry"]   # two circuits side by side


def test_reference_state_uses_weekly_load_backup_and_texts(reference_db):
    past = full_state(connect(), parse_ts("2025-01-01T11:00"))
    assert {l["id"]: l["status"] for l in past["lines"]}["Poste11-Poste12"] == "consignee"
    assert past["analysis"]["kpis"]["measured_transits"]
    st = full_state(connect(), parse_ts("2027-01-02T10:00"))
    s13 = next(s for s in st["substations"] if s["id"] == "Poste13")
    assert s13["security"] == "non_alimente" and s13["peak_load_mw"] == 6.0 and s13["backup_mw"] == 5
    assert s13["backup"]["hta_from"] == ["Poste12", "Poste11"]   # nearest postes still supplied (the source is not a poste)
    sec = next(c for c in st["constraints"] if c["type"] == "secours")
    assert sec["values"]["deficit_mw"] == 1.0 and sec["level"] == "critique"
    assert any(c["type"] == "consigne" and c["details"] == ["Consigne fictive 1"] for c in st["constraints"])


def test_weekly_load_applies_continuously_all_week(reference_db, monkeypatch):
    """Business rule: the weekly evening peak Q80 of a poste applies to every day and hour of its week."""
    def load(at):
        st = full_state(connect(), parse_ts(at))
        return next(s for s in st["substations"] if s["id"] == "Poste11")
    night, evening, sunday = load("2027-01-05T03:00"), load("2027-01-05T19:00"), load("2027-01-10T14:00")
    assert night["load_mw"] == evening["load_mw"] == sunday["load_mw"] == 15.0    # week 1 value, all week long
    assert night["load_week"] == sunday["load_week"] == 1 and night["served_mw"] == 15.0
    assert night["backup"] is None or night["backup"]["need_mw"] == 15.0         # compared with the HTA takeover as is
    monkeypatch.setitem(settings()["analysis"], "weekly_load_continuous", False)
    monkeypatch.setitem(settings()["analysis"], "hour_profile", [0.5] * 24)
    assert load("2027-01-05T03:00")["load_mw"] == 7.5                            # option: hour profile applied


def test_views_open_on_a_date_covered_by_the_workbook(reference_db):
    from fastapi.testclient import TestClient
    from app.main import app
    meta = TestClient(app).get("/api/meta").json()
    assert meta["default_at"] == "2027-01-02T10:00"      # 2 h into the first planned work
    assert meta["compare_at"] == "2025-01-02T10:00"      # same day in the history year
    presets = {p["label"]: (p["a"], p["b"]) for p in meta["compare_presets"]}
    assert presets["Passé ↔ futur (même jour calendaire)"] == ("2025-01-02T10:00", "2027-01-02T10:00")
    assert presets["Veille ↔ premier jour de travaux"] == ("2027-01-01T10:00", "2027-01-02T10:00")
    assert presets["Pointe d'hiver ↔ été 2025 (historique)"] == ("2025-01-15T19:00", "2025-07-15T19:00")


# ---------- a substation name that is not anonymised (EDF's workbook has one) ----------
def _workbook_with_real_name(path):
    """Same workbook plus a poste "ALPHA" (stand-in for a real name): absent from the postes sheet,
    present in a line name, an hourly header, a planned work (lower case) and a constraint text."""
    from openpyxl import load_workbook
    _workbook(path)
    wb = load_workbook(path)
    wb["lignes"].append(["ALPHA-Poste13"])
    ws = wb["lignes_dispo_histo"]
    col = ws.max_column + 1
    ws.cell(row=1, column=col, value="ALPHA-Poste13")
    for row in range(2, ws.max_row + 1):
        ws.cell(row=row, column=col, value=0 if 20 <= row - 2 < 23 else 1)   # out 20:00 -> 23:00 on 1 Jan 2025
    wb["evenements_prev"].append(["alpha-Poste13", datetime(2027, 1, 3, 8), datetime(2027, 1, 3, 17), 10])
    wb["contraintes_texte"].append(["ALPHA-Poste13", 1, "Prévenir le poste Alpha avant consignation"])
    wb.save(path)


@pytest.fixture
def real_name_db(tmp_path, monkeypatch):
    import import_reference
    import seed
    path = tmp_path / "ref.xlsx"
    _workbook_with_real_name(path)
    monkeypatch.setitem(settings()["reference"], "sources", {"Poste10": {"kind": "centrale", "source_mw": 100},
                                                             "PosteX1": {"kind": "centrale", "source_mw": 50}})
    monkeypatch.setitem(settings()["reference"], "bouclages", [])
    report = import_reference.main(path)
    yield report
    seed.main("demo")


def test_unanonymised_name_is_renamed_and_its_line_kept(real_name_db):
    rep = real_name_db
    assert rep["lignes"] == 6 and rep["postes"] == 5          # the line is kept, not dropped
    assert "alpha" not in repr(rep).lower()                    # nor in the report printed on the console
    conn = connect()
    for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall():
        for row in conn.execute(f"SELECT * FROM {table}"):
            assert "alpha" not in repr(tuple(row)).lower(), table
    x1 = dict(conn.execute("SELECT * FROM substations WHERE id = 'PosteX1'").fetchone())
    assert x1["name"] == "PosteX1 (position approximative)" and x1["kind"] == "centrale"
    events = {(r[0], r[1]) for r in conn.execute("SELECT source, end_ts FROM line_events WHERE line_id = 'PosteX1-Poste13'")}
    assert events == {("historique", "2025-01-01T23:00"), ("previsionnel", "2027-01-03T18:00")}
    text = conn.execute("SELECT text FROM line_constraints WHERE line_id = 'PosteX1-Poste13'").fetchone()[0]
    assert text == "Prévenir le poste PosteX1 avant consignation"
    # with the line and its source kept, Poste13 is no longer an antenna
    st = full_state(conn, parse_ts("2027-01-15T19:00"))
    assert next(s for s in st["substations"] if s["id"] == "Poste13")["security"] == "securise"


def test_position_of_a_missing_poste_from_config(tmp_path, monkeypatch):
    import import_reference
    import seed
    path = tmp_path / "ref.xlsx"
    _workbook_with_real_name(path)
    monkeypatch.setitem(settings()["reference"], "positions", {"PosteX1": [41.5, 9.5]})
    monkeypatch.setitem(settings()["reference"], "bouclages", [])
    try:
        rep = import_reference.main(path)
        x1 = connect().execute("SELECT name, lat, lon FROM substations WHERE id = 'PosteX1'").fetchone()
        assert tuple(x1) == ("PosteX1", 41.5, 9.5)
        assert not any("approximative" in w for w in rep["warnings"])
    finally:
        seed.main("demo")


def test_bouclages_from_config_and_suggestion(tmp_path, monkeypatch):
    """Bouclages of config reference.bouclages become normally open lines; one re-feeds the poste cut by works."""
    import import_reference
    import seed
    from app import loops
    path = tmp_path / "ref.xlsx"
    _workbook(path)
    monkeypatch.setitem(settings()["reference"], "sources", {"Poste10": {"kind": "centrale", "source_mw": 100}})
    monkeypatch.setitem(settings()["reference"], "bouclages", [{"from": "Poste10", "to": "Poste13", "close_above_mw": 500},
                                                               {"from": "Poste10", "to": "Inconnu"}])
    try:
        rep = import_reference.main(path)
        assert rep["bouclages"] == 1 and any("Bouclage n°2" in w for w in rep["warnings"])
        line = dict(connect().execute("SELECT * FROM lines WHERE id = 'BCL-Poste10-Poste13'").fetchone())
        assert line["normally_open"] == 1 and line["close_above_mw"] == 500 and line["capacity_mw"] == 60
        res = loops.suggest(connect(), parse_ts("2027-01-02T10:00"))    # Poste12-Poste13 out: Poste13 cut
        assert [s["line_id"] for s in res["suggestions"]] == ["BCL-Poste10-Poste13"]
        assert "Poste13 de nouveau alimenté(s)" in res["suggestions"][0]["effects"]
    finally:
        seed.main("demo")


def test_admin_auto_id_on_synthetic_workbook_does_not_assume_demo_codes(reference_db, monkeypatch):
    """EDF-style ids are PosteNN, not P01. A new poste must still get a free P+digits id."""
    from fastapi.testclient import TestClient
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "right-password")
    from app.main import app
    c = TestClient(app)
    assert c.post("/api/auth/login", json={"role": "admin", "password": "right-password"}).status_code == 200
    r = c.post("/api/admin/substations", json={
        "name": "Nouveau poste", "kind": "poste", "lat": 42.05, "lon": 9.05, "load_mw": 7,
    })
    assert r.status_code == 200, r.text
    assert r.json()["id"] == "P01"
    assert c.delete("/api/admin/substations/P01").status_code == 200
