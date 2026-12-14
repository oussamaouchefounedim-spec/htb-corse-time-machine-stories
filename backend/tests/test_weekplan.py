"""« Prévision et optimisation du réseau » (weekplan.py): week by week, reference network vs the best tested
configuration of bouclages. Read only; every configuration is checked at the peak AND at each change instant."""
from fastapi.testclient import TestClient

from app import weekplan
from app.db import connect
from app.main import app
from app.timeutil import parse_ts

client = TestClient(app)
# demo network: P19 is fed by the antenna P18 – P19 only; the bouclage P17 – P19 can feed it again.
# Week of Monday 3 May 2027: no works, the network is healthy on Monday.
MONDAY = "2027-05-03T00:00"
NEXT = "2027-05-10T00:00"


def _with_events(rows, fn):
    """Run fn(conn) with extra planned works, then roll back (the database is never changed)."""
    conn = connect()
    conn.execute("SAVEPOINT wp")
    try:
        for line, start, end, regime in rows:
            conn.execute("INSERT INTO line_events (line_id, start_ts, end_ts, status, cause, source, regime) "
                         "VALUES (?, ?, ?, 'consignee', 'test', 'previsionnel', ?)", (line, start, end, regime))
        return fn(conn)
    finally:
        conn.execute("ROLLBACK TO wp")
        conn.execute("RELEASE wp")


def _week(conn, start=MONDAY, end=NEXT):
    r = weekplan.plan(conn, parse_ts(start), parse_ts(end))
    assert len(r["weeks"]) == 1
    return r["weeks"][0]


def _counts():
    c = connect()
    return [c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("substations", "lines", "line_events")]


def test_quiet_week_needs_no_change():
    w = _week(connect())
    assert w["status"] == "ok" and w["config"] == [] and w["variants_tested"] == 0
    assert "2027-05-03T19:00" in w["checked"]               # the daily peak is evaluated


def test_works_starting_mid_week_are_seen_although_monday_is_healthy():
    def run(conn):
        return _week(conn)
    w = _with_events([("L-P18-P19", "2027-05-05T10:00", "2027-05-07T18:00", "continu")], run)
    cut = [r for r in w["risks"] if r["type"] == "non_alimente"]
    assert cut and cut[0]["at"] == "2027-05-05T10:00"       # the start of the works, not the next peak
    assert cut[0]["serious"] and not any(r["serious"] for r in w["risks"] if r["type"] == "n1")
    assert w["checked"][0] < "2027-05-05" and "2027-05-05T10:00" in w["checked"]
    assert w["status"] == "change" and w["config"] == ["CLOSE:BCL-P17-P19"]
    rec = w["recommended"]
    assert rec["first_needed_at"] == "2027-05-05T10:00" and rec["after"]["postes_non_alimentes"] == 0
    assert w["reference"]["postes_non_alimentes"] == 1 and w["worst_at"] >= "2027-05-05T10:00"
    assert any(c["kind"] == "fermer" for c in w["changes"])


def test_daily_works_off_peak_are_evaluated_at_their_daily_start():
    """'journalier' works 08:00-12:00: the peak (19:00) is healthy, the daily window is not."""
    w = _with_events([("L-P18-P19", "2027-05-05T08:00", "2027-05-06T12:00", "journalier")], _week)
    assert "2027-05-05T08:00" in w["checked"]                # Thursday 08:00 = same network: evaluated once
    assert w["instants"] > w["evaluated"]
    assert any(r["type"] == "non_alimente" and r["at"] == "2027-05-05T08:00" for r in w["risks"])
    assert w["status"] == "change" and w["worst_at"].endswith("08:00")


def test_variant_with_a_new_critical_constraint_at_one_instant_is_rejected(monkeypatch):
    """The bouclage helps at the start of the works but (faked here) creates a critical constraint at a single
    later instant of the week: it is rejected, the improvement elsewhere does not compensate."""
    real = weekplan._Evaluator.judge
    target = {}

    def judge(self, sig, t, add):
        j = real(self, sig, t, add)
        if "CLOSE:BCL-P17-P19" in add and t == target["t"]:
            return {**j, "ok": False, "why": "crée une contrainte critique : surcharge simulée (test)"}
        return j

    def run(conn):
        w0 = _week(conn)
        target["t"] = parse_ts(w0["checked"][-1])               # one instant only, after the improvement
        assert w0["checked"][-1] > w0["recommended"]["first_needed_at"]
        monkeypatch.setattr(weekplan._Evaluator, "judge", judge)
        return _week(conn)
    w = _with_events([("L-P18-P19", "2027-05-05T10:00", "2027-05-07T18:00", "continu")], run)
    assert w["status"] == "none" and w["recommended"] is None and w["config"] == []
    assert w["rejected"][0]["why"].startswith("crée une contrainte critique")


def test_no_improvement_found_and_nothing_written():
    """P04 has a single line and no bouclage: cutting it mid-week has no remedy among the configurations."""
    before = _counts()
    w = _with_events([("L-P03-P04", "2027-05-05T10:00", "2027-05-06T18:00", "continu")], _week)
    assert w["status"] == "none" and w["recommended"] is None and w["variants_tested"] > 0
    assert any(r["type"] == "non_alimente" for r in w["risks"])
    r = client.post("/api/forecast/plan", json={"start": "2027-04-01", "end": "2027-06-30"})
    assert r.status_code == 200 and len(r.json()["weeks"]) >= 13
    assert _counts() == before


def test_next_week_goes_back_to_normal_operation():
    def run(conn):
        return weekplan.plan(conn, parse_ts(MONDAY), parse_ts("2027-05-17T00:00"))["weeks"]
    w1, w2 = _with_events([("L-P18-P19", "2027-05-05T10:00", "2027-05-07T18:00", "continu")], run)
    assert w1["config"] == ["CLOSE:BCL-P17-P19"] and w2["status"] == "ok"
    assert [c["kind"] for c in w2["changes"]] == ["rouvrir"]


def test_period_is_checked():
    assert client.post("/api/forecast/plan", json={"start": "2027-01-01", "end": "2028-03-01"}).status_code == 400
    assert client.post("/api/forecast/plan", json={"start": "2027-05-10", "end": "2027-05-01"}).status_code == 400
    r = client.post("/api/forecast/plan", json={"start": "2027-05-03", "end": "2027-05-03"}).json()   # one day
    assert r["weeks"][0]["start"] == "2027-05-03T00:00" and r["weeks"][0]["end"] == "2027-05-04T00:00"
