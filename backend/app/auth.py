"""Minimal admin session (hackathon). Lot C can add the operator role without rewriting this.

The admin password is read from HTB_ADMIN_PASSWORD, stored only as a PBKDF2 digest in memory,
and is never returned by /api/config. Sessions live in this process (lost on restart).
"""
import hashlib
import hmac
import os
import secrets
import time

from fastapi import Cookie, HTTPException, Response
from pydantic import BaseModel, Field

COOKIE = "htb_session"
TTL_S = 8 * 3600
_PBKDF2_ROUNDS = 200_000
_ROLES = ("admin",)          # "operator" will join here in lot C

# token -> {role, exp}
_sessions: dict[str, dict] = {}
# (salt, digest) of the current env password, or None if unset
_secret: tuple[bytes, bytes] | None = None
_pw_seen: str | None = object()  # type: ignore[assignment]


class LoginRequest(BaseModel):
    role: str = Field(max_length=20)
    password: str = Field(max_length=200)


def _refresh_secret():
    """Re-read the env var (tests monkeypatch it). Never put the password in settings()."""
    global _secret, _pw_seen
    pw = os.environ.get("HTB_ADMIN_PASSWORD") or ""
    if pw != _pw_seen:
        _pw_seen = pw
        if not pw:
            _secret = None
        else:
            salt = os.urandom(16)
            digest = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, _PBKDF2_ROUNDS)
            _secret = (salt, digest)
    return _secret


def admin_configured() -> bool:
    return _refresh_secret() is not None


def _verify(password: str) -> bool:
    secret = _refresh_secret()
    if secret is None:
        raise HTTPException(503, "Administration non configurée")
    salt, digest = secret
    got = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, _PBKDF2_ROUNDS)
    return hmac.compare_digest(got, digest)


def _set_cookie(response: Response, token: str | None):
    if token:
        response.set_cookie(COOKIE, token, httponly=True, samesite="strict", max_age=TTL_S, path="/")
    else:
        response.delete_cookie(COOKIE, path="/")


def login(req: LoginRequest, response: Response) -> dict:
    if req.role not in _ROLES:
        raise HTTPException(401, "Identifiants incorrects")
    if not _verify(req.password):
        raise HTTPException(401, "Identifiants incorrects")
    token = secrets.token_urlsafe(32)
    _sessions[token] = {"role": req.role, "exp": time.time() + TTL_S}
    _set_cookie(response, token)
    return {"role": req.role}


def logout(response: Response, token: str | None) -> dict:
    if token:
        _sessions.pop(token, None)
    _set_cookie(response, None)
    return {"ok": True}


def session_of(token: str | None) -> dict | None:
    if not token:
        return None
    s = _sessions.get(token)
    if not s:
        return None
    if s["exp"] < time.time():
        _sessions.pop(token, None)
        return None
    return s


def me(token: str | None) -> dict:
    s = session_of(token)
    return {"role": s["role"]} if s else {"role": None}


def require_admin(htb_session: str | None = Cookie(default=None, alias=COOKIE)) -> dict:
    """FastAPI dependency: admin session. 503 if the password is not set, 401 if anonymous, 403 if another role."""
    if not admin_configured():
        raise HTTPException(503, "Administration non configurée")
    s = session_of(htb_session)
    if s is None:
        raise HTTPException(401, "Authentification requise")
    if s["role"] != "admin":
        raise HTTPException(403, "Droits insuffisants")
    return s
