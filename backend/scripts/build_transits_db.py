"""Build the SEPARATE transits database (data/transits.sqlite by default) for the demo.

In production this database would hold EDF's measured transits. For the demo, it is filled with
the DC load-flow estimate of each past hour plus a little noise, for the last N days of history
(config data.transits_history_days). Run alone with:  python backend/scripts/build_transits_db.py
"""
import random
import sqlite3
import sys
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import path_setting, settings  # noqa: E402
from app.flows import compute_flows  # noqa: E402
from app.state import network_state  # noqa: E402
from app.timeutil import now as now_fn  # noqa: E402

SCHEMA = """
CREATE TABLE IF NOT EXISTS transits (
    line_id TEXT NOT NULL,
    ts TEXT NOT NULL,          -- hour, 'YYYY-MM-DDTHH:00' local time
    mw REAL NOT NULL,          -- positive = from_id -> to_id
    PRIMARY KEY (line_id, ts)
);
"""


def build_transits_db(network_conn, days: int | None = None) -> int:
    days = days if days is not None else settings()["data"]["transits_history_days"]
    path = path_setting("data", "transits_db")
    out = sqlite3.connect(path)
    out.executescript("DROP TABLE IF EXISTS transits;" + SCHEMA)
    rng = random.Random(7)
    end = now_fn().replace(minute=0)
    t = end - timedelta(days=days)
    rows = []
    while t <= end:
        flows = compute_flows(network_state(network_conn, t), t)["lines"]
        rows += [(lid, t.strftime("%Y-%m-%dT%H:00"), round(mw * rng.uniform(0.95, 1.05), 1)) for lid, mw in flows.items()]
        t += timedelta(hours=1)
    out.executemany("INSERT INTO transits VALUES (?, ?, ?)", rows)
    out.commit()
    out.close()
    return len(rows)


if __name__ == "__main__":
    from app.db import connect
    print(f"{build_transits_db(connect())} mesures écrites dans {path_setting('data', 'transits_db')}")
