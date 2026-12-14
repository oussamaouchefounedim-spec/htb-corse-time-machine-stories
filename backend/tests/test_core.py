"""Tests of the business rules. Run: cd backend && python -m pytest -q"""
import base64
import io

from fastapi.testclient import TestClient

from app import risks
from app.analysis import analyse
from app.db import connect
from app.importer import import_forecast
from app.main import app
from app.service import full_state
from app.state import network_state
from app.timeutil import parse_ts

client = TestClient(app)


def subs_by_id(state):
    return {s["id"]: s for s in state["substations"]}


def lines_by_id(state):
    return {l["id"]: l for l in state["lines"]}


# ---------- topology & N-1 ----------
def test_baseline_today_is_mostly_secure():
    st = network_state(connect(), parse_ts("2026-12-01T03:00"), ignore_events=True)
    a = analyse(st)
    s = subs_by_id(st)
    assert s["P04"]["security"] == "n1_fragile"      # fed by a single line (antenna)
    assert s["P19"]["security"] == "n1_fragile"
    assert s["P01"]["security"] == "securise"
    assert a["kpis"]["postes_non_alimentes"] == 0
    assert any(c["line_id"] == "L-P03-P04" for c in a["critical_lines"])


def test_historical_storm_islands_two_postes():
    st = network_state(connect(), parse_ts("2025-11-23T04:00"))
    analyse(st)
    s = subs_by_id(st)
    assert s["P03"]["security"] == "non_alimente"
    assert s["P04"]["security"] == "non_alimente"


def test_lifecycle_projet_and_deposee():
    l27 = lines_by_id(network_state(connect(), parse_ts("2027-01-01T00:00")))
    l30 = lines_by_id(network_state(connect(), parse_ts("2030-01-01T00:00")))
    assert l27["L-T3-T2"]["status"] == "projet"
    assert l30["L-T3-T2"]["status"] == "en_service"
    assert l30["I-ICB-S"]["status"] == "deposee"


def test_journalier_regime_restores_at_night():
    conn = connect()
    day = lines_by_id(network_state(conn, parse_ts("2027-02-16T10:00")))
    night = lines_by_id(network_state(conn, parse_ts("2027-02-16T22:00")))
    assert day["L-T1-P08"]["status"] == "consignee"
    assert night["L-T1-P08"]["status"] == "en_service"


# ---------- degraded state, annotations ----------
def test_degraded_line_limits_capacity_but_stays_energised():
    l = lines_by_id(full_state(connect(), parse_ts("2027-07-15T12:00")))["L-P03-P04"]
    assert l["status"] == "degrade"
    assert l["limit_pct"] == 75
    assert l["usable_mw"] == round(l["capacity_mw"] * 0.75, 1)


def test_annotation_adds_a_note_without_changing_status():
    st = full_state(connect(), parse_ts("2027-09-10T12:00"))
    l = lines_by_id(st)["L-T1-P08"]
    assert l["status"] == "en_service"
    assert any("Capteurs" in n for n in l["notes"])
    assert any(c["type"] == "annotation" for c in st["constraints"])


# ---------- transits & constraints ----------
def test_flows_are_balanced_and_reported():
    st = full_state(connect(), parse_ts("2027-01-15T19:00"))
    k = st["analysis"]["kpis"]
    gen = sum(s["gen_mw"] for s in st["substations"])
    served = sum(s["served_mw"] for s in st["substations"])
    assert abs(gen - served) < 1.0          # supply = demand
    assert k["shed_mw"] == 0
    assert not any(c["type"] == "surcharge" for c in st["constraints"])  # normal regime: no overload
    assert all(l["flow_mw"] is not None for l in st["lines"] if l["status"] in ("en_service", "degrade"))


def test_islanded_poste_creates_critical_constraint_with_mw():
    st = full_state(connect(), parse_ts("2027-04-20T10:00"))
    c = [c for c in st["constraints"] if c["type"] == "non_alimente"]
    assert c and c[0]["substation_ids"] == ["P07"] and c[0]["values"]["load_mw"] > 0


def test_opening_lines_can_create_overloads():
    # Simulate opening two lines feeding the west area: the remaining ones take the load.
    st = full_state(connect(), parse_ts("2027-01-15T19:00"), out=["L-T2-P18", "L-T2-P17"])
    assert any(c["type"] in ("surcharge", "charge_elevee") for c in st["constraints"])


def test_measured_transits_come_from_other_database():
    st = full_state(connect(), parse_ts("2026-12-08T19:00"))
    assert st["analysis"]["kpis"]["measured_transits"] is True
    assert any(l["flow_source"] == "mesure" for l in st["lines"])


# ---------- planning ----------
def test_risk_scan_finds_conflict_and_islanding():
    found = risks.scan(connect())
    p07 = [w for w in found if any(i["id"] == "P07" and i["after"] == "non_alimente" for i in w["issues"])]
    assert p07 and p07[0]["severity"] == "critique"
    assert {"T27-003", "T27-004", "T27-005"} <= {w["work_ref"] for w in p07[0]["works"]}
    assert any(i["type"] == "import" for w in found for i in w["issues"])
    # annotations are never blamed as works
    assert not any(w["work_ref"] == "T27-014" for r in found for w in r["works"])


def test_suggest_shift_resolves_conflict():
    res = risks.suggest_shift(connect(), "T27-005")
    assert res["current_conflicts"] >= 1
    assert res["suggestions"], "a shifted date without conflict should exist"
    row = connect().execute("SELECT start_ts FROM line_events WHERE work_ref='T27-005'").fetchone()
    assert row[0] == "2027-04-20T08:00"   # the dry-run never modifies the DB


def test_importer_reports_errors_and_reads_degraded():
    conn = connect()
    data = ("reference;ligne;debut;fin;regime;nature;motif;limitation_pct\n"
            "E-1;P07 – H4;2027-05-03 08:00;2027-05-03 17:00;journalier;Consignation;ok;\n"
            "E-2;L-INCONNUE;2027-05-04 08:00;2027-05-04 17:00;continu;Consignation;ko;\n"
            "E-3;L-P05-P06;2027-05-05 08:00;2027-05-06 17:00;continu;Limitation;ok;60\n"
            "E-4;L-P05-P06;2027-05-07 08:00;2027-05-08 17:00;continu;Limitation;sans valeur;\n").encode()
    rep = import_forecast(conn, "t.csv", data, replace=False)
    assert rep["rows_ok"] == 2 and rep["rows_error"] == 2
    conn.execute("DELETE FROM line_events WHERE batch_id=?", (rep["batch_id"],))
    conn.commit()


def test_compare_presets_of_the_demo_dataset():
    meta = client.get("/api/meta").json()
    presets = {p["label"]: p for p in meta["compare_presets"]}
    assert len(presets) == 4 and all(p["a"] < p["b"] for p in presets.values())
    p07 = presets["Veille ↔ jour du conflit P07"]
    r = client.get("/api/compare", params={"t1": p07["a"], "t2": p07["b"]}).json()
    assert any(d["id"] == "P07" and d["security_b"] == "non_alimente" for d in r["substation_diff"])
    storm = presets["Passé ↔ futur : tempête du 23/11/2025 ↔ même jour 2027"]
    r = client.get("/api/compare", params={"t1": storm["a"], "t2": storm["b"]}).json()
    assert not r["a"]["is_forecast"] and r["b"]["is_forecast"]          # history vs works programme
    assert any(d["status_a"] == "defaut" for d in r["diff"])            # storm faults only on A


# ---------- API ----------
def test_api_endpoints():
    assert client.get("/api/meta").status_code == 200
    cfg = client.get("/api/config").json()
    assert "statuses" in cfg and "api_key" not in str(cfg["security"])
    r = client.get("/api/state", params={"at": "2027-04-20T10:00", "out": "L-P01-P02"})
    assert r.status_code == 200
    assert any(l["status"] == "simulee" for l in r.json()["lines"])
    r = client.get("/api/compare", params={"t1": "2027-01-15T12:00", "t2": "2029-09-15T12:00"})
    assert r.status_code == 200 and r.json()["diff"]
    assert client.get("/api/state", params={"at": "garbage"}).status_code == 400


def test_upload_rejects_bad_extension():
    r = client.post("/api/forecast/import", files={"file": ("x.exe", b"MZ", "application/octet-stream")})
    assert r.status_code == 400


def test_import_requires_api_key_when_configured(monkeypatch):
    from app.config import settings
    monkeypatch.setitem(settings()["security"], "api_key", "secret")
    files = {"file": ("x.csv", b"ouvrage;date_debut;date_fin\n", "text/csv")}
    assert client.post("/api/forecast/import", files=files).status_code == 401
    assert client.post("/api/forecast/import", files=files, headers={"X-API-Key": "bad"}).status_code == 401
    assert "secret" not in client.get("/api/config").text
    ok = client.post("/api/forecast/import", files=files, data={"replace": "false"}, headers={"X-API-Key": "secret"})
    assert ok.status_code != 401


def _tiny_png() -> str:
    from PIL import Image  # pillow comes with python-docx's test deps? fall back to a static PNG
    buf = io.BytesIO()
    Image.new("RGB", (4, 4), "white").save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def test_docx_export():
    try:
        png = _tiny_png()
    except ImportError:
        png = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA"
               "hKmMIQAAAABJRU5ErkJggg==")
    r = client.post("/api/export/docx", json={"at": "2027-04-20T10:00", "network_png": png,
                                               "substation_pngs": {"P07": png}})
    assert r.status_code == 200
    assert r.content[:2] == b"PK"   # docx = zip
    import io
    from docx import Document
    r = client.post("/api/export/docx", json={"at": "2027-04-20T10:00", "network_png": png,
                                               "substation_pngs": {"P07": png, "HTA:P07": png}})   # P07 isolated
    assert r.status_code == 200
    texts = [p.text for p in Document(io.BytesIO(r.content)).paragraphs]
    assert any(t.startswith("Schéma HTA (20 kV)") for t in texts)
    bad = client.post("/api/export/docx", json={"at": "2027-04-20T10:00", "network_png": "data:image/png;base64,AAAA"})
    assert bad.status_code == 400


# ---------- busbar / transformer outages, backup, second failure ----------
def test_opening_a_busbar_cuts_the_substation_and_its_lines():
    st = full_state(connect(), parse_ts("2027-01-15T19:00"), out=["BUS:P05"])
    s = subs_by_id(st)["P05"]
    assert s["bus_out"] and s["security"] == "non_alimente"
    assert all(l["status"] == "simulee" for l in st["lines"]
               if "P05" in (l["from_id"], l["to_id"]) and l["status"] != "projet" and not l["normally_open"])
    assert any(c["type"] == "non_alimente" and "jeu de barres" in c["message"] for c in st["constraints"])


def test_opening_transformers_limits_what_the_substation_delivers():
    one = subs_by_id(full_state(connect(), parse_ts("2027-01-15T19:00"), out=["TR:P04:TR1"]))["P04"]
    assert one["transfo_cap_mw"] == round(36 * 0.95, 1) and one["served_mw"] == one["load_mw"]   # TR2 is enough
    st = full_state(connect(), parse_ts("2027-01-15T19:00"), out=["TR:P04:TR1", "TR:P04:TR2"])
    both = subs_by_id(st)["P04"]
    assert both["served_mw"] == 0 and both["load_mw"] > 0
    assert any(c["type"] == "delestage" and "transformateurs" in c["message"] for c in st["constraints"])


def test_cut_substation_gets_a_backup_check():
    st = full_state(connect(), parse_ts("2027-04-20T10:00"))
    c = [c for c in st["constraints"] if c["type"] == "secours" and c["substation_ids"] == ["P07"]]
    assert c and c[0]["values"]["need_mw"] > 0 and c[0]["values"]["backup_mw"] == 16   # summer backup of P07
    assert "HTA" in c[0]["title"] and "réseau HTA (20 kV) depuis" in c[0]["message"]
    p07 = subs_by_id(st)["P07"]
    assert p07["backup"]["hta_from"] and all(subs_by_id(st)[n]["security"] != "non_alimente" for n in p07["backup"]["hta_from"])


def test_n1_constraint_names_the_line_whose_loss_would_cut_the_substation():
    st = full_state(connect(), parse_ts("2027-01-15T19:00"))
    c = next(c for c in st["constraints"] if c["type"] == "n1" and c["substation_ids"] == ["P04"])
    assert "L-P03-P04" in c["line_ids"] and any("P03 – P04" in d for d in c["details"])


# ---------- bouclages (lines open in normal operation) and loop-closing suggestions ----------
def test_bouclage_is_open_in_normal_operation_and_not_an_outage():
    st = full_state(connect(), parse_ts("2027-01-15T19:00"))
    bcl = lines_by_id(st)["BCL-P17-P19"]
    assert bcl["status"] == "ouverte" and bcl["flow_mw"] is None and not bcl["sim_closed"]
    assert subs_by_id(st)["P19"]["security"] == "n1_fragile"          # an open bouclage is not a path
    k = st["analysis"]["kpis"]
    assert k["lines_out"] == 0 and k["lines_existing"] == sum(
        1 for l in st["lines"] if l["status"] not in ("projet", "deposee") and not l["normally_open"])


def test_closing_a_bouclage_in_simulation_meshes_the_network():
    st = full_state(connect(), parse_ts("2027-01-15T19:00"), out=["CLOSE:BCL-P17-P19"])
    bcl = lines_by_id(st)["BCL-P17-P19"]
    assert bcl["status"] == "en_service" and bcl["sim_closed"] and bcl["flow_mw"] is not None
    assert subs_by_id(st)["P19"]["security"] == "securise"
    assert any(c["type"] == "bouclage" and c["line_ids"] == ["BCL-P17-P19"] for c in st["constraints"])


def test_works_on_a_bouclage_win_over_closing_it():
    conn = connect()
    conn.execute("SAVEPOINT t")
    try:
        conn.execute("INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime) "
                     "VALUES ('BCL-P17-P19', '2027-01-15T00:00', '2027-01-16T00:00', 'consignee', 'test', 'previsionnel', 'continu')")
        st = full_state(conn, parse_ts("2027-01-15T19:00"), out=["CLOSE:BCL-P17-P19"])
        assert lines_by_id(st)["BCL-P17-P19"]["status"] == "consignee"
    finally:
        conn.execute("ROLLBACK TO t")
        conn.execute("RELEASE t")


def test_loop_suggestion_refeeds_a_cut_poste_without_writing_anything():
    from app import loops
    conn = connect()
    before = conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0]
    res = loops.suggest(conn, parse_ts("2027-04-20T10:00"))           # works cut P07
    top = res["suggestions"][0]
    assert top["line_id"] == "BCL-P05-P07" and top["action"] == "CLOSE:BCL-P05-P07"
    assert any("P07" in e and "de nouveau alimenté" in e for e in top["effects"])
    assert conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0] == before


def test_loop_suggestion_relieves_an_overload():
    from app import loops
    res = loops.suggest(connect(), parse_ts("2028-02-08T10:00"))      # T2 - P18 overloaded during works
    s = next(s for s in res["suggestions"] if s["line_id"] == "BCL-P10-P12")
    assert any(e.startswith("T2 – P18 :") for e in s["effects"])


def test_loop_suggestion_on_high_production_only_for_bouclages_with_a_threshold():
    from app import loops
    peak = loops.suggest(connect(), parse_ts("2027-01-15T19:00"))     # no problem, production above 280 MW
    assert peak["problems"] == 0 and peak["production_mw"] >= 280
    assert [s["line_id"] for s in peak["suggestions"]] == ["BCL-P10-P12"]
    assert any("seuil de fermeture 280 MW" in e for e in peak["suggestions"][0]["effects"])
    night = loops.suggest(connect(), parse_ts("2027-05-12T04:00"))
    assert night["production_mw"] < 280 and night["suggestions"] == []


def test_loop_suggest_api():
    r = client.get("/api/loops/suggest", params={"at": "2027-04-20T10:00"})
    assert r.status_code == 200 and r.json()["suggestions"][0]["line_id"] == "BCL-P05-P07"
    # on top of a simulation that already closes it: nothing more to suggest for that bouclage
    r = client.get("/api/loops/suggest", params={"at": "2027-04-20T10:00", "out": "CLOSE:BCL-P05-P07"})
    assert all(s["line_id"] != "BCL-P05-P07" for s in r.json()["suggestions"])


def test_loop_suggestion_shows_heavily_loaded_lines_it_would_load_more():
    from app.loops import worsened
    b0 = {"loading": {"A": 109, "B": 50, "C": 95}}
    b1 = {"loading": {"A": 111, "B": 70, "C": 96}}
    assert worsened(b0, b1, {"A": "Ligne A", "B": "Ligne B", "C": "Ligne C"}, high=90) == ["Ligne A : 109 % → 111 %"]


# ---------- several simulation scenarios at the same instant ----------
SCENARIOS = [{"id": "a", "name": "Fermer le bouclage P05-P07", "out": ["CLOSE:BCL-P05-P07"]},
             {"id": "b", "name": "Ouvrir P03-P04", "out": ["L-P03-P04"]}]


def test_scenarios_are_compared_at_the_same_instant_without_writing_anything():
    from app import scenarios
    conn = connect()
    before = conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0]
    res = scenarios.compare(conn, parse_ts("2027-04-20T10:00"), SCENARIOS)     # works cut P07
    a, b = res["scenarios"]
    assert res["reference"]["postes_non_alimentes"] >= 1
    assert any("P07" in n for n in a["restored"]) and a["delta"]["postes_non_alimentes"] == -1
    assert any("P04" in n for n in b["new_cut"]) and b["delta"]["postes_non_alimentes"] == 1
    assert b["new_constraints"] and a["out"] == ["CLOSE:BCL-P05-P07"]
    assert res["best_id"] == "a"
    assert conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0] == before


def test_scenarios_list_the_transits_that_change_most_line_by_line():
    from app import scenarios
    res = scenarios.compare(connect(), parse_ts("2027-04-20T10:00"), SCENARIOS)
    a = res["scenarios"][0]["flow_changes"]          # closing P05-P07 re-feeds P07
    assert a and len(a) <= scenarios.FLOW_TOP
    assert all(abs(f["delta_mw"]) >= scenarios.FLOW_MIN_MW for f in a)
    assert [abs(f["delta_mw"]) for f in a] == sorted((abs(f["delta_mw"]) for f in a), reverse=True)
    loop = next(f for f in a if f["line_id"] == "BCL-P05-P07")
    assert loop["before_mw"] == 0 and loop["after_mw"] > 0 and loop["delta_mw"] == loop["after_mw"]
    b = res["scenarios"][1]["flow_changes"]          # opening P03-P04: its transit falls to 0
    opened = next(f for f in b if f["line_id"] == "L-P03-P04")
    assert opened["after_mw"] == 0 and opened["before_mw"] > 0 and opened["status"] == "simulee"


def test_state_can_estimate_transits_where_measures_exist():
    past = {"at": "2026-12-08T10:00"}                # inside the measured transits of the demo
    measured = client.get("/api/state", params=past).json()
    assert any(l["flow_source"] == "mesure" for l in measured["lines"])
    estimated = client.get("/api/state", params={**past, "estimate": "true"}).json()
    assert all(l["flow_source"] != "mesure" for l in estimated["lines"])
    assert any(l["flow_source"] == "estime" for l in estimated["lines"])


def test_no_best_scenario_when_they_tie():
    from app import scenarios
    same = [{"id": "x", "name": "X", "out": ["L-P03-P04"]}, {"id": "y", "name": "Y", "out": ["L-P03-P04"]}]
    assert scenarios.compare(connect(), parse_ts("2027-04-20T10:00"), same)["best_id"] is None


def test_scenarios_api_limits():
    r = client.post("/api/scenarios/compare", json={"at": "2027-04-20T10:00", "scenarios": SCENARIOS})
    assert r.status_code == 200 and len(r.json()["scenarios"]) == 2
    many = [dict(SCENARIOS[0], id=str(i)) for i in range(7)]
    assert client.post("/api/scenarios/compare", json={"at": "2027-04-20T10:00", "scenarios": many}).status_code == 400
    assert client.post("/api/scenarios/compare", json={"at": "2027-04-20T10:00", "scenarios": []}).status_code == 422
