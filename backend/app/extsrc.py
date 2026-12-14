"""Shared plumbing for the external sources of the Contre-expertise (fire.py, terrain.py, roads.py, weather.py).

- One JSON file per request in `data/cache/` (key = source + parameters): the data never changes once observed
  (history, terrain) or is kept for the day (forecasts), so the review works offline once the cache is filled.
- A neutral User-Agent (no personal or project detail): some public services refuse anonymous clients.
- `status()` describes a source honestly: "ok", "cache", "indisponible: <raison>", "désactivée", "non utilisée".
  A source that failed is reported as unavailable; nothing is ever invented in its place.
- Privacy: modules send only regional areas (bounding box of the island, ~5 km tiles or fixed regional points),
  never the coordinates of a poste.
"""
import hashlib
import json
import logging
import struct
import zlib
from datetime import datetime, timezone
from pathlib import Path

import httpx

from .config import settings
from .db import DB_PATH

log = logging.getLogger(__name__)


def cfg() -> dict:
    return settings()["review"]


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


def cache_dir() -> Path:
    return DB_PATH.parent / "cache"


def _path(kind: str, key) -> Path:
    h = hashlib.sha1(json.dumps(key, sort_keys=True, default=str).encode()).hexdigest()[:16]
    return cache_dir() / f"{kind}_{h}.json"


def cached(kind: str, key, fetch, fetch_allowed: bool = True) -> tuple[dict | None, str]:
    """(data, status). data = the cached JSON, or fetch() stored with its retrieval time.
    status: "cache" (read from disk), "ok" (just fetched) or "indisponible: <reason>"."""
    path = _path(kind, key)
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8")), "cache"
        except (OSError, ValueError):
            pass
    if not fetch_allowed:
        return None, _last_error.get(str(path), PENDING)
    try:
        data = fetch()
    except (httpx.HTTPError, ValueError, OSError, KeyError, zlib.error, struct.error) as e:
        log.warning("%s fetch failed: %s", kind, type(e).__name__)
        _last_error[str(path)] = f"indisponible: {type(e).__name__}"
        return None, _last_error[str(path)]
    _last_error.pop(str(path), None)
    data = {"retrieved_at": utc_now(), **data}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
    except OSError:
        pass
    return data, "ok"


_last_error: dict = {}                                 # cache file -> status of its last failed fetch
PENDING = "indisponible: récupération en cours (délai dépassé), relancer la revue dans un instant"


def client() -> httpx.Client:
    return httpx.Client(timeout=cfg()["timeout_s"], headers={"User-Agent": cfg()["user_agent"]}, follow_redirects=True)


RETRY_CODES = (429, 502, 503, 504)


def request(method: str, url: str, retries: int = 2, **kw) -> httpx.Response:
    """HTTP call with a short exponential backoff when a public server says it is busy (Overpass asks for it)."""
    import time
    with client() as c:
        for attempt in range(retries + 1):
            r = c.request(method, url, **kw)
            if r.status_code not in RETRY_CODES or attempt == retries:
                r.raise_for_status()
                return r
            time.sleep(2 * 3 ** attempt)                   # 2 s, then 6 s
    raise AssertionError("unreachable")


def merge_status(statuses: list[str]) -> str:
    """One status for a source queried several times: unavailable if any part failed."""
    bad = [s for s in statuses if s.startswith("indisponible")]
    if bad:
        return bad[0] if len(bad) == len(statuses) else f"partielle ({len(bad)}/{len(statuses)} requêtes en échec)"
    return "ok" if statuses else "non utilisée"


def tile_of(lat: float, lon: float, deg: float) -> tuple[float, float]:
    """South-west corner of the regular tile of `deg` degrees containing the point (only this tile is sent)."""
    return round((lat // deg) * deg, 6), round((lon // deg) * deg, 6)


def png_rgba(data: bytes) -> tuple[int, int, list]:
    """Decode a non-interlaced 8-bit PNG (RGB, RGBA or palette) into (width, height, rows of (r, g, b, a)).
    Standard library only (no imaging dependency)."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("pas une image PNG")
    i, idat, plte, trns = 8, b"", None, None
    w = h = depth = ctype = interlace = 0
    while i < len(data):
        n, = struct.unpack(">I", data[i:i + 4])
        t, d = data[i + 4:i + 8], data[i + 8:i + 8 + n]
        if t == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", d)
        elif t == b"PLTE":
            plte = [tuple(d[k:k + 3]) for k in range(0, len(d), 3)]
        elif t == b"tRNS":
            trns = list(d)
        elif t == b"IDAT":
            idat += d
        i += 12 + n
    if depth != 8 or interlace or ctype not in (2, 3, 6):
        raise ValueError("format PNG non pris en charge")
    bpp = {2: 3, 3: 1, 6: 4}[ctype]
    raw = zlib.decompress(idat)
    stride = w * bpp
    rows, prev = [], bytearray(stride)
    for y in range(h):
        f = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            if f == 1:
                line[x] = (line[x] + a) & 255
            elif f == 2:
                line[x] = (line[x] + b) & 255
            elif f == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        prev = line
        if ctype == 6:
            px = [tuple(line[k:k + 4]) for k in range(0, stride, 4)]
        elif ctype == 2:
            px = [(*line[k:k + 3], 255) for k in range(0, stride, 3)]
        else:
            px = [(*plte[v], trns[v] if trns and v < len(trns) else 255) for v in line]
        rows.append(px)
    return w, h, rows
