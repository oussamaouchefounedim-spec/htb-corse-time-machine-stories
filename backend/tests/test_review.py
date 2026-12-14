"""Contre-expertise (review.py): stress tests, model vs measurements, assumptions, weather context.
No test reaches Open-Meteo (conftest.no_real_weather_call): the weather is faked here. The other external
sources are offline in tests (conftest.no_real_external_call); their parsers are tested in test_review_sources.py."""
from datetime import date, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from app import review, weather
from app.config import settings
from app.db import connect
from app.main import app
from app.timeutil import parse_ts

client = TestClient(app)
REAL_FETCH = weather._fetch      # captured at import, before conftest replaces it in each test
AT = "2027-04-20T10:00"            # demo: three works at once, P07 cut
CLOSE = ["CLOSE:BCL-P05-P07"]


def fake_data(gust=30.0, snow=0.0, tmin=5.0):
    days = [(date(2021, 1, 1) + timedelta(i)).isoformat() for i in range(365 * 5 + 1)]
    n = len(days)
    return {"retrieved_at": "2026-12-11T08:00Z", "years": [2021, 2025],
            "points": [{**p, "grid_lat": p["lat"], "grid_lon": p["lon"], "grid_elevation": 500,
                        "daily": {"time": days, "wind_gusts_10m_max": [gust] * n, "snowfall_sum": [snow] * n,
                                  "temperature_2m_min": [tmin] * n, "precipitation_sum": [0.0] * n}}
                       for p in settings()["review"]["weather_points"]]}


@pytest.fixture
def weather_ok(monkeypatch, tmp_path):
    """Weather fetch faked (gusts set by the test), cache in a temporary folder; .calls counts the fetches."""
    monkeypatch.setattr(weather, "cache_dir", lambda: tmp_path)
    state = {"gust": 30.0, "calls": 0}

    def fetch(y0, y1):
        state["calls"] += 1
        return fake_data(state["gust"])
    monkeypatch.setattr(weather, "_fetch", fetch)
    return state


@pytest.fixture
def weather_offline(monkeypatch, tmp_path):
    monkeypatch.setattr(weather, "cache_dir", lambda: tmp_path)

    def fetch(y0, y1):
        raise httpx.ConnectError("no network")
    monkeypatch.setattr(weather, "_fetch", fetch)


def _ids(r):
    return {f["id"] for f in r["findings"]}


def _counts(conn):
    return [conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("substations", "lines", "line_events")]


def test_review_is_read_only_and_every_finding_is_explained(weather_ok):
    conn = connect()
    before = _counts(conn)
    r = review.review(conn, parse_ts(AT), CLOSE, "Fermer P05 – P07")
    assert _counts(conn) == before
    assert r["strategy"]["changes"] == ["Fermeture du bouclage P05 – P07"] or r["strategy"]["changes"][0].startswith("Fermeture du bouclage")
    assert {"manque:modele", "manque:bouclage"} <= _ids(r)
    for f in r["findings"]:
        assert f["kind"] in ("verifie", "hypothese", "manquant")
        assert f["category"] in ("electrique", "meteo", "qualite", "n1", "hta", "travaux", "feu", "terrain")
        assert f["rule"] and f["severity"] in ("haute", "moyenne", "basse", None) and isinstance(f["limitations"], list)
        assert "elements" in f["affected"] and "period" in f["affected"]
        assert f["title"] and f["message"] and f["why"] and f["verify"] and f["source"]["name"] and f["source"]["nature"]
    assert [t["id"] for t in r["tests"]] == ["capacite", "charge", "reprise"]
    assert "safe" not in str(r).lower() and "score" not in r          # no overall verdict


def test_a_stress_that_changes_the_conclusion_is_reported(weather_ok, monkeypatch):
    monkeypatch.setitem(settings()["review"]["stress"], "capacity_pct", -90)
    r = review.review(connect(), parse_ts(AT), CLOSE)
    cap = next(t for t in r["tests"] if t["id"] == "capacite")
    assert not cap["holds"] and cap["changes"]
    f = next(f for f in r["findings"] if f["id"] == "stress:capacite")
    assert f["kind"] == "hypothese" and f["confidence"] == "élevée"


def test_no_stress_finding_when_the_conclusion_holds(weather_ok, monkeypatch):
    for k in ("capacity_pct", "load_pct", "backup_pct"):
        monkeypatch.setitem(settings()["review"]["stress"], k, 0)
    r = review.review(connect(), parse_ts(AT), CLOSE)
    assert all(t["holds"] for t in r["tests"])
    assert not any(i.startswith("stress:") for i in _ids(r))


def test_future_study_without_measurements_says_evidence_is_missing(weather_ok):
    r = review.review(connect(), parse_ts(AT), CLOSE)
    assert r["model_check"] is None and "mesures:absentes" in _ids(r)
    assert "meteo:horizon" in _ids(r)              # 2027: beyond any forecast


def test_past_study_is_compared_with_measured_transits(weather_ok):
    r = review.review(connect(), parse_ts("2026-11-20T10:00"), [])
    assert r["model_check"] and r["model_check"]["same_instant"] and r["model_check"]["lines"] > 0


def test_weather_offline_is_said_and_nothing_is_invented(weather_offline):
    r = review.review(connect(), parse_ts(AT), CLOSE)
    assert r["weather"]["status"].startswith("offline")
    assert "meteo:archive:indisponible" in _ids(r)
    assert any("Open-Meteo" in s for s in r["summary"]["sources_unavailable"])
    assert not any(i.startswith(("meteo:vent", "meteo:neige", "meteo:observe")) for i in _ids(r))


def test_weather_finding_only_when_the_data_supports_it(weather_ok):
    calm = review.review(connect(), parse_ts(AT), CLOSE)
    assert not any(i.startswith("meteo:vent") for i in _ids(calm))
    weather_ok["gust"] = 95.0
    for p in weather.cache_dir().glob("weather_*.json"):
        p.unlink()
    windy = review.review(connect(), parse_ts(AT), CLOSE)
    f = next(f for f in windy["findings"] if f["id"].startswith("meteo:vent"))
    assert f["kind"] == "hypothese" and not f["substation_ids"] and f["source"]["url"].startswith("https://open-meteo.com")
    assert f["source"]["retrieved_at"] == "2026-12-11T08:00Z" and "2021–2025" in f["source"]["period"]
    assert "ne prouve pas l'exposition d'une ligne précise" in f["message"]


def test_weather_is_cached_on_disk(weather_ok):
    review.review(connect(), parse_ts(AT), CLOSE)
    review.review(connect(), parse_ts(AT), CLOSE)
    assert weather_ok["calls"] == 1 and list(weather.cache_dir().glob("weather_*.json"))


def test_only_regional_points_are_sent_to_open_meteo(monkeypatch, tmp_path):
    """Privacy: the request carries the config's regional points, never the coordinates of a poste."""
    sent = {}

    class Resp:
        def raise_for_status(self):
            pass

        def json(self):
            return fake_data()["points"]

    def get(url, params, timeout):
        sent.update(params)
        return Resp()
    monkeypatch.setattr(weather.httpx, "get", get)
    monkeypatch.setattr(weather, "cache_dir", lambda: tmp_path)
    monkeypatch.setattr(weather, "_fetch", REAL_FETCH)
    data, status = weather.load()
    pts = settings()["review"]["weather_points"]
    assert status == "ok" and sent["latitude"] == ",".join(f"{p['lat']:.2f}" for p in pts)
    poste_lats = {f"{r[0]:.2f}" for r in connect().execute("SELECT lat FROM substations")}
    assert not set(sent["latitude"].split(",")) & poste_lats - {f"{p['lat']:.2f}" for p in pts}


def test_review_api_limits(weather_ok):
    assert client.post("/api/review", json={"at": AT, "out": CLOSE, "name": "A"}).status_code == 200
    assert client.post("/api/review", json={"at": AT, "out": ["x"] * 101}).status_code == 422
    assert client.post("/api/review", json={"at": "pas une date"}).status_code == 400
