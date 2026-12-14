"""Admin session: cookie, 401/403/503, no secret in /api/config."""
from fastapi.testclient import TestClient

from app.main import app


def test_config_never_contains_the_admin_password(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "secret-for-tests")
    cfg = TestClient(app).get("/api/config").json()
    blob = str(cfg).lower()
    assert "secret-for-tests" not in blob
    assert "htb_admin_password" not in blob
    assert cfg["security"]["admin_enabled"] is True


def test_wrong_password_is_401(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "right-password")
    r = TestClient(app).post("/api/auth/login", json={"role": "admin", "password": "wrong"})
    assert r.status_code == 401
    assert r.json()["detail"] == "Identifiants incorrects"


def test_unknown_role_is_401_even_with_the_password(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "right-password")
    r = TestClient(app).post("/api/auth/login", json={"role": "operator", "password": "right-password"})
    assert r.status_code == 401


def test_admin_route_without_session_is_401(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "right-password")
    r = TestClient(app).get("/api/admin/session")
    assert r.status_code == 401
    assert r.json()["detail"] == "Authentification requise"


def test_login_logout_round_trip(monkeypatch):
    monkeypatch.setenv("HTB_ADMIN_PASSWORD", "right-password")
    c = TestClient(app)
    r = c.post("/api/auth/login", json={"role": "admin", "password": "right-password"})
    assert r.status_code == 200 and r.json()["role"] == "admin"
    assert c.cookies.get("htb_session")
    assert c.get("/api/auth/me").json() == {"role": "admin"}
    assert c.get("/api/admin/session").status_code == 200
    c.post("/api/auth/logout")
    assert c.get("/api/auth/me").json() == {"role": None}


def test_missing_password_is_503(monkeypatch):
    monkeypatch.delenv("HTB_ADMIN_PASSWORD", raising=False)
    c = TestClient(app)
    r = c.post("/api/auth/login", json={"role": "admin", "password": "x"})
    assert r.status_code == 503
    assert r.json()["detail"] == "Administration non configurée"
    assert c.get("/api/admin/session").status_code == 503
