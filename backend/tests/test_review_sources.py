"""Contre-expertise: new detection rules (N-1, HTA, overlaps, reactance, access, fire, forecast), external sources
(EFFIS, Copernicus DEM via Open-Meteo, OpenStreetMap / Overpass, Open-Meteo forecast) and the Word report.

No test reaches the Internet (conftest.no_real_external_call). The parsers are tested on real responses recorded
once from each service (tests/fixtures, see README there) and replayed by a fake HTTP client.
"""
import io
import json
from datetime import date, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app import extsrc, fire, review, roads, terrain, weather
from app.config import settings
from app.db import connect
from app.main import app
from app.service import full_state
from app.timeutil import parse_ts

FIX = Path(__file__).parent / "fixtures"
client = TestClient(app)
AT = "2027-04-20T10:00"                       # demo: three works at once, P07 cut


class FakeResp:
    def __init__(self, status=200, content=b"", ctype="application/json"):
        self.status_code, self.content, self.headers = status, content, {"content-type": ctype}

    def json(self):
        return json.loads(self.content)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("err", request=httpx.Request("GET", "http://x"), response=httpx.Response(self.status_code))


class FakeClient:
    """Replays recorded responses; handler(method, url, params, data) -> FakeResp; every call is logged."""
    def __init__(self, handler, calls):
        self.handler, self.calls = handler, calls

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def request(self, method, url, params=None, data=None, **k):
        self.calls.append({"method": method, "url": url, "params": params or {}, "data": data or {}})
        return self.handler(method, url, params or {}, data or {})

    def get(self, url, params=None, **k):
        return self.request("GET", url, params=params)

    def post(self, url, data=None, **k):
        return self.request("POST", url, data=data)


@pytest.fixture
def net(monkeypatch, tmp_path):
    """Fake network: set .handler; .calls lists the requests. Cache in a fixed temp folder (cache tests)."""
    state = {"handler": None, "calls": []}
    monkeypatch.setattr(extsrc, "client", lambda: FakeClient(lambda *a: state["handler"](*a), state["calls"]))
    monkeypatch.setattr(extsrc, "cache_dir", lambda: tmp_path)
    monkeypatch.setattr("time.sleep", lambda s: None)
    return state


def png(name):
    return FakeResp(200, (FIX / name).read_bytes(), "image/png")


def hot_point(min_class):
    """A point of the island where the recorded EFFIS image (15/08/2025) has a class >= min_class."""
    grid = fire.classify((FIX / "effis_fwi_2025-08-15.png").read_bytes())
    b = settings()["review"]["fire_bbox"]
    step = settings()["review"]["fire_px_deg"]
    for y, row in enumerate(grid):
        for x, ch in enumerate(row):
            if ch != "0" and int(ch) >= min_class:
                return {"id": "PX", "name": "PX", "lat": b[3] - (y + 0.5) * step, "lon": b[0] + (x + 0.5) * step, "kind": "poste"}, int(ch)
    raise AssertionError("no such class in the fixture")


def cool_point():
    grid = fire.classify((FIX / "effis_fwi_2025-08-15.png").read_bytes())
    b, step = settings()["review"]["fire_bbox"], settings()["review"]["fire_px_deg"]
    for y, row in enumerate(grid):
        for x, ch in enumerate(row):
            if ch == "1":
                return {"id": "PC", "name": "PC", "lat": b[3] - (y + 0.5) * step, "lon": b[0] + (x + 0.5) * step, "kind": "poste"}


# ---------- EFFIS (fire danger) ----------
def test_png_decoder_reads_the_real_effis_image():
    grid = fire.classify((FIX / "effis_fwi_2025-08-15.png").read_bytes())
    assert len(grid) == 180 and all(len(r) == 110 for r in grid)
    classes = {ch for r in grid for ch in r}
    assert classes <= set("0123456") and {"1", "3", "5"} <= classes          # mid-August: low to extreme


def test_an_empty_effis_image_means_no_data_not_low_danger(net):
    net["handler"] = lambda *a: png("effis_fwi_empty.png")
    data, status = fire.day_grid(date(2027, 3, 10))
    assert data is None and status == "sans donnée"


def test_only_the_island_bounding_box_is_sent_to_effis(net):
    net["handler"] = lambda *a: png("effis_fwi_2025-08-15.png")
    p, _ = hot_point(3)
    fire.context(date.today(), [p])
    params = net["calls"][0]["params"]
    assert params["BBOX"] == ",".join(str(x) for x in settings()["review"]["fire_bbox"])
    assert str(round(p["lat"], 3)) not in json.dumps(net["calls"])


def test_high_fire_danger_on_the_study_day_is_a_verified_condition_at_the_poste_only(net):
    net["handler"] = lambda *a: png("effis_fwi_2025-08-15.png")
    hot, cls = hot_point(4)
    t = datetime.combine(date.today(), datetime.min.time()).replace(hour=10)
    src, findings, obs = review.fire_findings(t, [hot, cool_point()])
    f = next(f for f in findings if f["id"] == "feu:jour")
    assert f["kind"] == "verifie" and f["severity"] == "haute"
    assert f["substation_ids"] == ["PX"] and f["line_ids"] == []                # never a line: routes unknown
    assert "ne prouve pas l'exposition d'une ligne" in f["message"]
    assert src["status"] == "ok" and src["retrieved_at"] and {o["postes"][0] for o in obs} == {"PX", "PC"}
    assert all(o["resolution"] and o["nature"] and o["date"] and o["location"] for o in obs)


def test_low_fire_danger_gives_no_finding(net):
    net["handler"] = lambda *a: png("effis_fwi_2025-08-15.png")
    t = datetime.combine(date.today(), datetime.min.time())
    _, findings, obs = review.fire_findings(t, [cool_point()])
    assert findings == [] and obs                                            # observation kept, no padding


def test_beyond_the_forecast_the_usual_danger_of_the_period_is_an_assumption(net):
    net["handler"] = lambda *a: png("effis_fwi_2025-08-15.png")
    hot, _ = hot_point(3)
    t = datetime.combine(date.today() + timedelta(days=400), datetime.min.time())
    _, findings, obs = review.fire_findings(t, [hot])
    f = next(f for f in findings if f["id"] == "feu:periode")
    assert f["kind"] == "hypothese" and f["substation_ids"] == ["PX"]
    assert len(net["calls"]) == settings()["review"]["fire_years"]           # same day of the past years


def test_no_fire_data_for_the_period_is_evidence_missing(net):
    net["handler"] = lambda *a: png("effis_fwi_empty.png")
    t = datetime.combine(date.today() + timedelta(days=400), datetime.min.time())
    _, findings, _ = review.fire_findings(t, [cool_point()])
    assert [f["id"] for f in findings] == ["feu:sans_donnee"] and findings[0]["kind"] == "manquant"


# ---------- Copernicus DEM (Open-Meteo elevation) ----------
def test_terrain_reads_the_real_response_and_sends_only_the_tile_grid(net):
    rec = json.loads((FIX / "elevation_tile_42.10_9.10.json").read_text())
    net["handler"] = lambda *a: FakeResp(200, json.dumps(rec).encode())
    p = {"id": "P", "lat": 42.1234, "lon": 9.1271}
    out = terrain.altitudes([p])
    v = out["values"]["P"]
    grid = terrain._grid(42.1, 9.1)
    nearest = min(range(len(grid)), key=lambda i: (grid[i][0] - p["lat"]) ** 2 + ((grid[i][1] - p["lon"]) * 0.74) ** 2)
    assert v["altitude_m"] == round(rec["elevation"][nearest]) and v["offset_m"] <= 300
    assert v["range_m"][0] <= v["altitude_m"] <= v["range_m"][1]
    sent = net["calls"][0]["params"]["latitude"].split(",")
    assert len(sent) == 100 and "42.1234" not in sent                       # grid of the 5 km tile, not the poste
    assert out["status"] == "ok" and out["retrieved_at"]
    terrain.altitudes([p])
    assert len(net["calls"]) == 1                                            # cached on disk


# ---------- OpenStreetMap (Overpass) ----------
def test_roads_from_the_real_overpass_tile_and_only_the_bbox_is_sent(net):
    body = (FIX / "overpass_tile_42.10_9.10.json").read_bytes()
    net["handler"] = lambda *a: FakeResp(200, body)
    out = roads.access([{"id": "P", "lat": 42.1234, "lon": 9.1271}])
    v = out["values"]["P"]
    assert v["road"]["highway"] in roads.ROADS and v["road"]["distance_m"] >= 0
    assert v["track"] is None or v["track"]["highway"] == "track"
    q = net["calls"][0]["data"]["data"]
    assert "(42.1,9.1,42.15,9.15)" in q and "42.1234" not in q
    assert out["osm_base"].startswith("20") and out["licence"].startswith("©")


def test_a_busy_overpass_is_retried_then_reported_unavailable(net):
    net["handler"] = lambda *a: FakeResp(502, b"busy", "text/plain")
    out = roads.access([{"id": "P", "lat": 42.1234, "lon": 9.1271}])
    assert out["status"].startswith("indisponible") and out["values"] == {}
    assert len(net["calls"]) == 3                                            # 1 try + 2 retries


def test_access_finding_only_for_a_critical_poste_far_from_mapped_roads(monkeypatch):
    focus = [{"id": i, "name": i, "lat": 42.1, "lon": 9.1} for i in ("P1", "P2", "P3")]
    monkeypatch.setattr(terrain, "altitudes", lambda pts, fetch=True: {"status": "ok", "retrieved_at": "x", "url": "u", "resolution": "r", "nature": "n",
                                                           "values": {i: {"altitude_m": 700, "offset_m": 100, "range_m": [650, 800], "tile": [42.1, 9.1, 0.05]} for i in ("P1", "P2", "P3")}})
    far = {"road": {"distance_m": 900, "highway": "tertiary"}, "track": None, "tile": [42.1, 9.1, 0.05], "edge_m": 2000}
    near = {"road": {"distance_m": 100, "highway": "tertiary"}, "track": None, "tile": [42.1, 9.1, 0.05], "edge_m": 2000}
    monkeypatch.setattr(roads, "access", lambda pts, fetch=True: {"status": "ok", "retrieved_at": "x", "url": "u", "nature": "n", "osm_base": "2026",
                                                      "values": {"P1": far, "P2": far, "P3": near}})
    findings, obs, sources = review.access_findings(datetime(2027, 1, 1), focus, critical={"P1", "P3"})
    assert [f["id"] for f in findings] == ["acces:P1"]                       # P2 not critical, P3 has a road
    f = findings[0]
    assert f["kind"] == "verifie" and f["substation_ids"] == ["P1"] and any("OSM" in x for x in f["limitations"])
    assert len(obs) == 6 and {s["status"] for s in sources} == {"ok"}


# ---------- Open-Meteo forecast ----------
def test_bad_forecast_on_the_study_day_is_verified_and_regional(net):
    t = datetime.combine(date.today() + timedelta(days=2), datetime.min.time()).replace(hour=10)
    pts = settings()["review"]["weather_points"]

    def handler(method, url, params, data):
        days = [(date.today() + timedelta(days=i)).isoformat() for i in range(16)]
        return FakeResp(200, json.dumps([{"elevation": 300, "daily": {"time": days, "wind_gusts_10m_max": [95.0] * 16,
                                                                     "snowfall_sum": [0.0] * 16, "temperature_2m_min": [5.0] * 16,
                                                                     "precipitation_sum": [0.0] * 16}} for _ in pts]).encode())
    net["handler"] = handler
    monkeypatch_data = {"retrieved_at": "x", "years": [2021, 2025], "points": []}
    focus = [{"id": "P1", "name": "P1", "lat": pts[0]["lat"] + 0.01, "lon": pts[0]["lon"]}]
    weather_load = weather.load
    try:
        weather.load = lambda fetch=True: (None, "offline: test")
        block, findings, obs, sources = review.weather_findings(t, focus)
    finally:
        weather.load = weather_load
    f = next(f for f in findings if f["id"].startswith("meteo:prevision:"))
    assert f["kind"] == "verifie" and f["substation_ids"] == [] and f["line_ids"] == []
    assert net["calls"][0]["params"]["latitude"] == ",".join(f"{p['lat']:.2f}" for p in pts)
    assert obs[0]["nature"] == "prévision (modèle)" and monkeypatch_data


# ---------- electrical rules ----------
def _sub(i, security="securise", **k):
    return {"id": i, "name": i, "kind": "poste", "active": True, "security": security, "load_mw": 10, "served_mw": 0, **k}


def test_n1_rule_new_fragility_caused_by_the_strategy_is_high():
    base = {"lines": [{"id": "L1", "name": "L1"}], "substations": [_sub("P1", "n1_fragile"), _sub("P2", "n1_fragile")],
            "constraints": [{"type": "n1", "level": "alerte", "message": "P1 : un seul chemin", "line_ids": ["L1"], "substation_ids": ["P1"], "details": []},
                            {"type": "n1", "level": "alerte", "message": "P2 : un seul chemin", "line_ids": [], "substation_ids": ["P2"], "details": []}]}
    ref = {"substations": [_sub("P1"), _sub("P2", "n1_fragile")]}
    f = {x["id"]: x for x in review.n1_findings(base, ref, datetime(2027, 1, 1))}
    assert f["n1:P1"]["severity"] == "haute" and "à cause de la stratégie" in f["n1:P1"]["title"] and f["n1:P1"]["line_ids"] == ["L1"]
    assert f["n1:P2"]["severity"] == "moyenne" and "pendant l'étude" in f["n1:P2"]["title"]
    assert all(x["kind"] == "verifie" for x in f.values())


def test_hta_rules_unknown_partial_tight_and_comfortable():
    full = lambda need, back: {"full": True, "need_mw": need, "backup_mw": back, "deficit_mw": 0, "season": "hiver", "hta_from": []}
    base = {"substations": [
        _sub("P1", "non_alimente", backup=None),
        _sub("P2", "non_alimente", backup={"full": False, "need_mw": 10, "backup_mw": 6, "deficit_mw": 4, "season": "hiver", "hta_from": ["P9"]}),
        _sub("P3", "non_alimente", backup=full(10, 10.5)),
        _sub("P4", "non_alimente", backup=full(10, 20)),
    ]}
    f = {x["id"]: x for x in review.hta_findings(base, datetime(2027, 1, 1))}
    assert f["hta:inconnue:P1"]["kind"] == "manquant" and f["hta:inconnue:P1"]["missing"]
    assert f["hta:partielle:P2"]["kind"] == "verifie" and f["hta:partielle:P2"]["severity"] == "haute"
    assert f["hyp:hta:P3"]["kind"] == "hypothese"
    assert not any(k.endswith("P4") for k in f)


def test_reactance_rule_only_on_lines_the_study_relies_on():
    base = {"lines": [{"id": "L1", "name": "L1", "reactance_ohm_per_km": None, "length_km": 10, "loading_pct": 10},
                      {"id": "L2", "name": "L2", "reactance_ohm_per_km": None, "length_km": 5, "loading_pct": 10},
                      {"id": "L3", "name": "L3", "reactance_ohm_per_km": 0.3, "length_km": 5, "loading_pct": 10}],
            "substations": []}
    f = {x["id"]: x for x in review.assumptions(base, [], {}, {"capacite"}, {"L1", "L3"}, datetime(2027, 1, 1))}
    assert f["hyp:reactance"]["line_ids"] == ["L1"]


def test_overlapping_planned_works_are_found_by_the_conflicts_engine():
    conn = connect()
    t = parse_ts(AT)
    base = full_state(conn, t, [], use_measured=False)
    names = {x["id"]: x["name"] for x in base["lines"] + base["substations"]}
    works, findings = review.overlap_findings(conn, t, [], base, names)
    assert works                                                             # works active at the study instant
    f = findings[0]
    assert f["kind"] == "verifie" and f["category"] == "travaux" and f["line_ids"]
    assert "risks.scan" in f["rule"] and f["evidence"]


# ---------- whole review, offline ----------
def test_offline_sources_are_reported_and_nothing_is_invented():
    r = review.review(connect(), parse_ts(AT), [], "Réseau de la date")
    ids = {f["id"] for f in r["findings"]}
    assert {"feu:indisponible", "terrain:indisponible", "routes:indisponible"} <= ids
    status = {s["name"]: s["status"] for s in r["sources"]}
    assert status[fire.SOURCE_NAME].startswith("indisponible") and status[roads.SOURCE_NAME].startswith("indisponible")
    assert not any(o["source"] in (fire.SOURCE_NAME, terrain.SOURCE_NAME, roads.SOURCE_NAME) for o in r["observations"])
    assert len(r["summary"]["sources_unavailable"]) >= 3 and r["summary"]["limitations"]
    assert set(r["counts"]) == {"verifie", "hypothese", "manquant"}


def test_regional_findings_never_highlight_a_line():
    r = review.review(connect(), parse_ts(AT), [])
    for f in r["findings"]:
        if f["category"] in ("meteo", "feu", "terrain"):
            assert f["line_ids"] == []


# ---------- Word report ----------
def test_report_contains_findings_sources_and_the_engineer_decisions():
    conn = connect()
    before = conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0]
    r = client.post("/api/review/report", json={"at": AT, "out": [], "name": "Étude test",
                                                "decisions": {"manque:modele": {"status": "limitation", "note": "AC hors périmètre"}}})
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/vnd.openxmlformats")
    from docx import Document
    doc = Document(io.BytesIO(r.content))
    text = "\n".join(p.text for p in doc.paragraphs) + "\n".join(c.text for t in doc.tables for row in t.rows for c in row.cells)
    for needle in ("Étude test", "Synthèse des preuves", "Preuves manquantes", "Règle de détection", "Vérification humaine recommandée",
                   "Limitation acceptée – AC hors périmètre", "Sources", "Jeu de données", "indisponible"):
        assert needle in text, needle
    assert conn.execute("SELECT COUNT(*) FROM line_events").fetchone()[0] == before


def test_report_without_findings_says_so():
    from app.review_report import build_docx
    r = review.review(connect(), parse_ts(AT), [])
    r["findings"], r["counts"] = [], {"verifie": 0, "hypothese": 0, "manquant": 0}
    from docx import Document
    doc = Document(io.BytesIO(build_docx(r, {})))
    assert any("Aucun constat" in p.text for p in doc.paragraphs)


def test_report_api_limits():
    long_note = {"x": {"status": "verifie", "note": "a" * 301}}
    assert client.post("/api/review/report", json={"at": AT, "decisions": long_note}).status_code == 422
