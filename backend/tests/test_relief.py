"""3D relief view: the browser gets the elevation source and the relief risk thresholds from the config
(the altitudes and risks are computed in the browser, frontend/src/relief.ts)."""
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app

client = TestClient(app)


def test_public_config_exposes_relief_thresholds_and_winter_months():
    response = client.get("/api/config").json()
    r = response["relief"]
    cfg = settings()
    assert r["enabled"] is True
    assert r["dem_url"].startswith("https://") and "{z}" in r["dem_url"]
    assert r["icing_altitude_m"] == cfg["relief"]["icing_altitude_m"] > r["access_altitude_m"] > 0
    assert r["winter_months"] == cfg["analysis"]["winter_months"]      # same winter as the HTA takeover
    assert 0 < r["sample_km"] <= 2 and r["dem_zoom"] <= r["dem_max_zoom"]


def test_public_config_exposes_map_decluttering_options():
    decluttering = client.get("/api/config").json()["map"]["decluttering"]
    assert decluttering["cluster_radius_px"] > 0
    assert decluttering["zoom_overview_max"] < decluttering["zoom_detail_min"]
    assert decluttering["max_labels_per_viewport"] > 0
    assert decluttering["default_display_mode"] in {"intelligent", "simplifie", "detaille", "personnalise"}
    assert decluttering["label_priority"]["critical"] > decluttering["label_priority"]["attention"]
