import os
import sys
import tempfile
from pathlib import Path

# Must be set before the app modules are imported.
_tmp = Path(tempfile.mkdtemp())
os.environ["HTB_DB"] = str(_tmp / "test.sqlite")
os.environ["HTB_TRANSITS_DB"] = str(_tmp / "transits.sqlite")
os.environ["APP_NOW"] = "2026-12-09T12:00"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import pytest  # noqa: E402


@pytest.fixture(scope="session", autouse=True)
def seeded_db():
    import seed
    seed.main("demo")
    yield


@pytest.fixture(autouse=True)
def no_real_ai_call(monkeypatch):
    """No test may reach OpenAI (it costs money and needs the network): tests that need an answer fake _post."""
    from app import ai

    def forbidden(body):
        raise AssertionError("real OpenAI call in a test")

    monkeypatch.setattr(ai, "_post", forbidden)
    for var in ("OPENROUTER_API_KEY", "OPENAI_API_KEY", "HTB_AI_MODEL"):   # the developer's real keys (.env) stay out
        monkeypatch.delenv(var, raising=False)
    ai._calls.clear()
    yield


@pytest.fixture(autouse=True)
def no_real_weather_call(monkeypatch, tmp_path_factory):
    """No test may reach Open-Meteo: tests that need weather fake weather._fetch."""
    from app import weather

    import httpx

    def forbidden(y0, y1):
        raise httpx.ConnectError("réseau coupé dans les tests")   # offline, never the real service

    monkeypatch.setattr(weather, "_fetch", forbidden)
    monkeypatch.setattr(weather, "cache_dir", lambda: tmp_path_factory.mktemp("weather"))
    yield


@pytest.fixture(autouse=True)
def no_real_external_call(monkeypatch, tmp_path_factory):
    """No test may reach EFFIS, the elevation API, Overpass or the forecast: every external HTTP call of the
    Contre-expertise goes through extsrc.client(), which fails here; the disk cache is a fresh temp folder.
    Tests of the parsers fake the fetch functions with recorded real responses (tests/fixtures)."""
    import httpx

    from app import extsrc, review

    def forbidden(*a, **k):
        raise httpx.ConnectError("réseau coupé dans les tests")   # behaves like an offline server

    monkeypatch.setattr(extsrc, "client", forbidden)
    monkeypatch.setattr(extsrc, "cache_dir", lambda: tmp_path_factory.mktemp("cache"))
    monkeypatch.setattr(review, "warm_in_background", lambda: None)
    yield
