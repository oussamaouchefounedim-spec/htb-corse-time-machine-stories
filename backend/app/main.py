"""REST API of the prototype. Interactive documentation: http://localhost:8000/docs"""
import hmac
import json
import sqlite3
from datetime import timedelta
from pathlib import Path

from fastapi import Cookie, Depends, FastAPI, File, Form, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import admin_network, auth, exporter, grid_planner, importer, loops, propose, review, risks, scenarios, weather, weekplan
from .config import ROOT, public_settings, settings
from .db import connect
from .service import full_state
from .timeutil import fmt, now as now_fn, parse_ts

app = FastAPI(title="HTB Corse – Time Machine API", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings()["security"]["cors_origins"],
    allow_methods=["GET", "POST", "PATCH", "DELETE"],
    allow_headers=["Content-Type", "X-API-Key"],
    allow_credentials=True,
)

_risk_cache: dict = {}


# ---------- helpers ----------
def _t(value):
    if value is None:
        return now_fn()
    try:
        return parse_ts(value)
    except ValueError as e:
        raise HTTPException(400, str(e))


def require_write_access(x_api_key: str | None = Header(default=None)):
    """Write endpoints need the X-API-Key header when security.api_key is set (config or HTB_API_KEY)."""
    key = settings()["security"]["api_key"]
    if key and not hmac.compare_digest((x_api_key or "").encode(), key.encode()):
        raise HTTPException(401, "Clé API manquante ou invalide")


# ---------- read endpoints ----------
@app.get("/api/health")
def health():
    return {"ok": True}


@app.post("/api/auth/login")
def auth_login(req: auth.LoginRequest, response: Response):
    return auth.login(req, response)


@app.post("/api/auth/logout")
def auth_logout(response: Response, htb_session: str | None = Cookie(default=None, alias=auth.COOKIE)):
    return auth.logout(response, htb_session)


@app.get("/api/auth/me")
def auth_me(htb_session: str | None = Cookie(default=None, alias=auth.COOKIE)):
    return auth.me(htb_session)


@app.get("/api/admin/session", dependencies=[Depends(auth.require_admin)])
def admin_session():
    """Probe for the Dashboard: 503 if admin is not configured, 401 without a session."""
    return {"ok": True, "role": "admin"}


@app.post("/api/admin/substations")
def admin_create_substation(data: admin_network.SubstationIn, _=Depends(auth.require_admin)):
    return admin_network.create_substation(connect(), data)


@app.patch("/api/admin/substations/{sid}")
def admin_patch_substation(sid: str, data: admin_network.SubstationPatch, _=Depends(auth.require_admin)):
    return admin_network.patch_substation(connect(), sid, data)


@app.post("/api/admin/substations/{sid}/decommission")
def admin_decommission_substation(sid: str, body: admin_network.AtBody, _=Depends(auth.require_admin)):
    return admin_network.decommission_substation(connect(), sid, body.at)


@app.delete("/api/admin/substations/{sid}")
def admin_delete_substation(sid: str, _=Depends(auth.require_admin)):
    return admin_network.delete_substation(connect(), sid)


@app.post("/api/admin/lines")
def admin_create_line(data: admin_network.LineIn, _=Depends(auth.require_admin)):
    return admin_network.create_line(connect(), data)


@app.patch("/api/admin/lines/{lid}")
def admin_patch_line(lid: str, data: admin_network.LinePatch, _=Depends(auth.require_admin)):
    return admin_network.patch_line(connect(), lid, data)


@app.post("/api/admin/lines/{lid}/decommission")
def admin_decommission_line(lid: str, body: admin_network.AtBody, _=Depends(auth.require_admin)):
    return admin_network.decommission_line(connect(), lid, body.at)


@app.delete("/api/admin/lines/{lid}")
def admin_delete_line(lid: str, _=Depends(auth.require_admin)):
    return admin_network.delete_line(connect(), lid)


class ApplyConnectionIn(BaseModel):
    at: str | None = None
    create: list[dict] = Field(default_factory=list)
    decommission: list[dict] = Field(default_factory=list)


@app.post("/api/admin/substations/{sid}/suggest-connection")
def admin_suggest_connection(sid: str, at: str | None = None, _=Depends(auth.require_admin)):
    return grid_planner.suggest_connection(connect(), sid, at)


@app.post("/api/admin/substations/{sid}/apply-connection")
def admin_apply_connection(sid: str, body: ApplyConnectionIn, _=Depends(auth.require_admin)):
    return grid_planner.apply_connection(connect(), sid, body.model_dump())


@app.get("/api/admin/history")
def admin_history(_=Depends(auth.require_admin)):
    return admin_network.history_state(connect())


@app.post("/api/admin/undo")
def admin_undo(_=Depends(auth.require_admin)):
    return admin_network.undo_last(connect())


@app.post("/api/admin/redo")
def admin_redo(_=Depends(auth.require_admin)):
    return admin_network.redo_last(connect())


@app.get("/api/config")
def config():
    """Public part of config/app.config.json (labels, colours, layers…), used by the web app."""
    return public_settings()


@app.get("/api/meta")
def meta():
    conn = connect()
    now = now_fn()
    lo, hi = conn.execute("SELECT MIN(start_ts), MAX(end_ts) FROM line_events").fetchone()
    dates = [r[0] for r in conn.execute(
        "SELECT commissioned_at FROM lines WHERE commissioned_at IS NOT NULL "
        "UNION SELECT decommissioned_at FROM lines WHERE decommissioned_at IS NOT NULL")]
    t_min = parse_ts(lo) if lo else now - timedelta(days=365)
    t_max = max([now + timedelta(days=365)] + [parse_ts(x) for x in ([hi] if hi else []) + dates])
    counts = {
        "substations": conn.execute("SELECT COUNT(*) FROM substations").fetchone()[0],
        "lines": conn.execute("SELECT COUNT(*) FROM lines").fetchone()[0],
        "events_historique": conn.execute("SELECT COUNT(*) FROM line_events WHERE source='historique'").fetchone()[0],
        "events_previsionnel": conn.execute("SELECT COUNT(*) FROM line_events WHERE source='previsionnel'").fetchone()[0],
    }
    last = conn.execute("SELECT id, filename, imported_at, rows_ok, rows_error FROM import_batches ORDER BY id DESC LIMIT 1").fetchone()
    try:
        info = dict(conn.execute("SELECT key, value FROM dataset_info").fetchall())
    except sqlite3.OperationalError:  # database built by an older version
        info = {}
    return {"now": fmt(now), "min": fmt(t_min.replace(hour=0, minute=0)), "max": fmt(t_max + timedelta(days=183)),
            "statuses": {k: v["label"] for k, v in settings()["statuses"].items()}, "counts": counts,
            "last_import": dict(last) if last else None,
            "dataset": info.get("label", settings()["app"]["demo_badge"]),
            # where the views open when the dataset does not cover "today" (null = now)
            "default_at": info.get("default_at"), "compare_at": info.get("compare_at"),
            # shortcuts of the Comparer view, written by the import of each dataset
            "compare_presets": json.loads(info.get("compare_presets") or "[]"),
            "milestones": [{"at": d, "label": "Évolution du réseau"} for d in sorted(dates)]}


@app.get("/api/state")
def state(at: str | None = None, out: str = Query("", max_length=2000), estimate: bool = False):
    """Full network picture at `at`: statuses, N-1 security, transits, constraints.
    `out` = what to change in simulation: line ids to open, "BUS:<substation>" (90 kV busbar), "TR:<substation>:<transformer>",
    "CLOSE:<line>" (close a bouclage, a line open in normal operation).
    `estimate` = DC estimate of the transits even where measures exist, to compare with a simulation like for like."""
    sim = [x for x in out.split(",") if x]
    return full_state(connect(), _t(at), sim, use_measured=not estimate)


@app.get("/api/loops/suggest")
def loops_suggest(at: str | None = None, out: str = Query("", max_length=2000)):
    """Bouclages worth closing at `at` (on top of the simulation `out`): decision support, nothing is applied."""
    return loops.suggest(connect(), _t(at), [x for x in out.split(",") if x])


@app.get("/api/compare")
def compare(t1: str, t2: str):
    conn = connect()
    a, b = full_state(conn, _t(t1)), full_state(conn, _t(t2))
    sb = {l["id"]: l for l in b["lines"]}
    diff = [{"line_id": l["id"], "name": l["name"], "status_a": l["status"], "status_b": sb[l["id"]]["status"],
             "event_a": l["event"], "event_b": sb[l["id"]]["event"]}
            for l in a["lines"] if l["status"] != sb[l["id"]]["status"]]
    ssb = {s["id"]: s for s in b["substations"]}
    sub_diff = [{"id": s["id"], "name": s["name"], "security_a": s["security"], "security_b": ssb[s["id"]]["security"]}
                for s in a["substations"] if s["security"] != ssb[s["id"]]["security"]]
    ka, kb = a["analysis"]["kpis"], b["analysis"]["kpis"]
    return {"a": a, "b": b, "diff": diff, "substation_diff": sub_diff,
            "kpi_delta": {k: kb[k] - ka[k] for k in ka if isinstance(ka[k], (int, float)) and not isinstance(ka[k], bool)}}


@app.get("/api/lines/{line_id}/events")
def line_events(line_id: str):
    conn = connect()
    if not conn.execute("SELECT 1 FROM lines WHERE id=?", (line_id,)).fetchone():
        raise HTTPException(404, "Ligne inconnue")
    return [dict(r) for r in conn.execute("SELECT * FROM line_events WHERE line_id=? ORDER BY start_ts", (line_id,))]


@app.get("/api/events")
def events(frm: str | None = Query(None, alias="from"), to: str | None = None):
    conn = connect()
    q, args = ("SELECT id, line_id, start_ts, end_ts, status, source, regime, cause, work_ref, note, limit_pct "
               "FROM line_events WHERE 1=1"), []
    if frm:
        q += " AND end_ts > ?"; args.append(fmt(_t(frm)))
    if to:
        q += " AND start_ts < ?"; args.append(fmt(_t(to)))
    return [dict(r) for r in conn.execute(q + " ORDER BY start_ts", args)]


@app.get("/api/forecast/risks")
def forecast_risks():
    conn = connect()
    key = (tuple(conn.execute("SELECT COUNT(*), MAX(id), MAX(batch_id) FROM line_events WHERE source='previsionnel'").fetchone()),
           fmt(now_fn())[:13])
    if key not in _risk_cache:
        _risk_cache.clear()
        _risk_cache[key] = risks.scan(conn)
    return _risk_cache[key]


@app.get("/api/forecast/suggest")
def forecast_suggest(work_ref: str = Query(..., max_length=64)):
    res = risks.suggest_shift(connect(), work_ref)
    if res is None:
        raise HTTPException(404, "Travaux inconnus")
    return res


@app.get("/api/forecast/batches")
def batches():
    return [dict(r) for r in connect().execute(
        "SELECT id, filename, imported_at, rows_ok, rows_error FROM import_batches ORDER BY id DESC")]


# ---------- write / export endpoints ----------
@app.post("/api/forecast/import", dependencies=[Depends(require_write_access)])
async def forecast_import(file: UploadFile = File(...), replace: bool = Form(True)):
    sec = settings()["security"]
    name = Path(file.filename or "upload.csv").name
    if Path(name).suffix.lower() not in sec["allowed_upload_extensions"]:
        raise HTTPException(400, f"Format refusé : {', '.join(sec['allowed_upload_extensions'])} uniquement")
    data = await file.read(sec["max_upload_mb"] * 1024 * 1024 + 1)
    if len(data) > sec["max_upload_mb"] * 1024 * 1024:
        raise HTTPException(413, f"Fichier trop volumineux (max {sec['max_upload_mb']} Mo)")
    try:
        report = importer.import_forecast(connect(), name, data, replace)
    except Exception as e:  # malformed file: never leak a stack trace
        raise HTTPException(400, f"Fichier illisible : {type(e).__name__}")
    _risk_cache.clear()
    return report


class Scenario(BaseModel):
    id: str = Field(max_length=40)
    name: str = Field(max_length=80)
    out: list[str] = Field(max_length=100)


class ScenariosRequest(BaseModel):
    at: str = Field(max_length=32)
    scenarios: list[Scenario] = Field(min_length=1)


@app.post("/api/scenarios/compare")
def scenarios_compare(req: ScenariosRequest):
    """Several simulations at the same instant, compared with the network without simulation (read only:
    nothing is written, so no API key). Scenario ids are those of `out` in /api/state."""
    if len(req.scenarios) > settings()["analysis"]["max_scenarios"]:
        raise HTTPException(400, f"Au plus {settings()['analysis']['max_scenarios']} stratégies")
    return scenarios.compare(connect(), _t(req.at), [s.model_dump() for s in req.scenarios])


class ReviewRequest(BaseModel):
    at: str = Field(max_length=32)
    name: str = Field(default="Stratégie", max_length=80)
    out: list[str] = Field(default_factory=list, max_length=100)


@app.post("/api/review")
def review_strategy(req: ReviewRequest):
    """Contre-expertise of a strategy: stress tests of its assumptions, model vs measured transits, assumptions
    in play and regional weather context, each finding with its evidence and source. Read only."""
    return review.review(connect(), _t(req.at), req.out, req.name)


class ReviewDecision(BaseModel):
    status: str = Field(default="", max_length=24)
    note: str = Field(default="", max_length=300)


class ReviewReportRequest(ReviewRequest):
    decisions: dict[str, ReviewDecision] = Field(default_factory=dict, max_length=200)


@app.post("/api/review/report")
def review_report(req: ReviewReportRequest):
    """French Word report of the Contre-expertise (recomputed server side, deterministic) with the engineer's
    decisions sent by the browser. Read only: the decisions are only printed in the report."""
    from .review_report import build_docx
    r = review.review(connect(), _t(req.at), req.out, req.name)
    data = build_docx(r, {k: v.model_dump() for k, v in req.decisions.items()})
    fname = f"contre-expertise_{r['at'][:10]}.docx"
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@app.on_event("startup")
def _warm_weather():
    weather.warm_in_background()     # fill the weather cache so the first review does not wait
    review.warm_in_background()      # terrain and road tiles of every poste (regional tiles only)


class PlanRequest(BaseModel):
    start: str = Field(max_length=32)
    end: str = Field(max_length=32)


@app.post("/api/forecast/plan")
def forecast_plan(req: PlanRequest):
    """« Prévision et optimisation du réseau » (Simulation tab): week by week over at most one year, the reference
    network and the best tested configuration of bouclages. Read only: nothing is written."""
    start, end = _t(req.start), _t(req.end)
    if len(req.end.strip()) == 10:                      # a date alone = the whole day
        end += timedelta(days=1)
    try:
        return weekplan.plan(connect(), start, end)
    except ValueError as e:
        raise HTTPException(400, str(e))


class ProposeRequest(BaseModel):
    at: str = Field(max_length=32)
    out: list[str] = Field(default_factory=list, max_length=100)
    ai: bool = Field(default=False, description="also ask the AI (OpenAI), each AI strategy is verified by the simulator")


@app.post("/api/strategies/propose")
def strategies_propose(req: ProposeRequest, x_api_key: str | None = Header(default=None)):
    """Manoeuvres that improve the network at `at`, on top of the simulation `out` (Simulation tab): closing
    bouclages, closing again what the simulation opened, and with `ai` the strategies of the AI once verified.
    Read only: nothing is written, no line is created. The AI step costs money: it needs the API key when one is set."""
    if req.ai:
        require_write_access(x_api_key)
    return propose.propose(connect(), _t(req.at), req.out, ai=req.ai)


class DocxRequest(BaseModel):
    at: str = Field(max_length=32)
    network_png: str = Field(max_length=15_000_000, description="data:image/png;base64,… of the network schema")
    substation_pngs: dict[str, str] = Field(default_factory=dict, description="{substation_id: data:image/png;base64,…}")
    out: list[str] = Field(default_factory=list, max_length=100)


@app.post("/api/export/docx")
def export_docx(req: DocxRequest):
    """Word report: network schema for the date + constraints (popups) + schemas of the substations concerned."""
    if len(req.substation_pngs) > 40:
        raise HTTPException(400, "Trop de schémas de postes")
    st = full_state(connect(), _t(req.at), req.out)
    try:
        data = exporter.build_docx(st, req.network_png, req.substation_pngs)
    except ValueError as e:
        raise HTTPException(400, str(e))
    filename = f"etat_reseau_{st['at'].replace(':', 'h')}.docx"
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


_dist = ROOT / "frontend" / "dist"
if _dist.exists():
    app.mount("/", StaticFiles(directory=_dist, html=True), name="frontend")
