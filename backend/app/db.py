import os
import sqlite3
from pathlib import Path

from .config import ROOT

DB_PATH = Path(os.environ.get("HTB_DB", ROOT / "data" / "htb.sqlite"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS substations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    voltage_kv INTEGER,
    kind TEXT NOT NULL,              -- poste | centrale | hydro | interconnexion
    source_mw REAL NOT NULL DEFAULT 0,
    source_from TEXT,                -- generation available from (e.g. new plant)
    source_until TEXT,               -- generation stopped after (e.g. plant shutdown)
    commissioned_at TEXT,
    decommissioned_at TEXT,
    load_mw REAL NOT NULL DEFAULT 0,  -- peak load fed by the substation (for the transit estimate)
    transformers TEXT,               -- JSON [{id, name, kv, mva}]
    backup_winter_mw REAL,           -- load that other equipment can take over if the poste is cut (winter)
    backup_summer_mw REAL            -- same, summer (reference dataset: "reprise poste N-2")
);

-- Weekly evening peak per poste (reference dataset "Pointe Soir Q80"); overrides load_mw when present.
CREATE TABLE IF NOT EXISTS substation_load_weekly (
    substation_id TEXT NOT NULL REFERENCES substations(id),
    week INTEGER NOT NULL,           -- ISO week 1..53
    load_mw REAL NOT NULL,
    PRIMARY KEY (substation_id, week)
);

-- Operating constraints written for each line (shown when the line is opened).
CREATE TABLE IF NOT EXISTS line_constraints (
    line_id TEXT NOT NULL REFERENCES lines(id),
    num INTEGER NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (line_id, num)
);

-- Free key/value information about the loaded dataset (e.g. its label for the badge).
CREATE TABLE IF NOT EXISTS dataset_info (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS lines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    from_id TEXT NOT NULL REFERENCES substations(id),
    to_id TEXT NOT NULL REFERENCES substations(id),
    voltage_kv INTEGER,
    tech TEXT,                       -- aerien | souterrain | sous-marin | hvdc
    length_km REAL,
    capacity_mw REAL,
    link_group TEXT,                 -- IC-A / IC-B: interconnection groups sharing one import limit
    commissioned_at TEXT,
    decommissioned_at TEXT,
    geometry TEXT,                   -- JSON [[lat, lon], ...] or NULL (straight line)
    normally_open INTEGER NOT NULL DEFAULT 0,  -- 1 = loop line ("bouclage"): open in normal operation,
                                               --     closed only on the operator's decision
    close_above_mw REAL,             -- bouclage: total production above which closing it is suggested
    reactance_ohm_per_km REAL        -- NULL = use analysis.reactance_ohm_per_km (demo flows stay unchanged)
);

-- One table for both past states (source='historique') and planned works (source='previsionnel').
CREATE TABLE IF NOT EXISTS line_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    line_id TEXT NOT NULL REFERENCES lines(id),
    start_ts TEXT NOT NULL,
    end_ts TEXT NOT NULL,
    status TEXT NOT NULL,            -- consignee | defaut | degrade | annotation
    cause TEXT,
    source TEXT NOT NULL DEFAULT 'historique',
    regime TEXT NOT NULL DEFAULT 'continu',  -- continu | journalier (out only between daily start/end hours)
    work_ref TEXT,
    batch_id INTEGER,
    note TEXT,                       -- free annotation shown on the map
    limit_pct REAL                   -- for 'degrade': usable share of the line capacity (e.g. 70)
);
CREATE INDEX IF NOT EXISTS idx_events_time ON line_events(start_ts, end_ts);
CREATE INDEX IF NOT EXISTS idx_events_line ON line_events(line_id);

CREATE TABLE IF NOT EXISTS import_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT,
    imported_at TEXT,
    rows_ok INTEGER,
    rows_error INTEGER,
    report TEXT
);

-- Dashboard admin: every write to substations / lines (never used by Simulation).
CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    action TEXT NOT NULL,
    asset_id TEXT,
    detail TEXT,
    undone INTEGER NOT NULL DEFAULT 0,
    undo_seq INTEGER
);
"""


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    ensure_schema(conn)
    return conn


ALL_TABLES = ("line_events", "import_batches", "line_constraints", "substation_load_weekly", "dataset_info",
              "admin_audit", "lines", "substations")


def reset_db(conn: sqlite3.Connection) -> None:
    """Empty database with the current schema. Drops tables instead of deleting the file,
    so it also works on Windows while the API server keeps the file open."""
    conn.execute("PRAGMA foreign_keys = OFF")
    conn.executescript("".join(f"DROP TABLE IF EXISTS {t};" for t in ALL_TABLES))
    conn.execute("PRAGMA foreign_keys = ON")
    init_db(conn)


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create missing tables/columns on a database built by an older seed (no full reseed)."""
    init_db(conn)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(lines)")}
    if "reactance_ohm_per_km" not in cols:
        conn.execute("ALTER TABLE lines ADD COLUMN reactance_ohm_per_km REAL")
        conn.commit()
    if "normally_open" not in cols:
        conn.execute("ALTER TABLE lines ADD COLUMN normally_open INTEGER NOT NULL DEFAULT 0")
        conn.commit()
    if "close_above_mw" not in cols:
        conn.execute("ALTER TABLE lines ADD COLUMN close_above_mw REAL")
        conn.commit()
    sub_cols = {r[1] for r in conn.execute("PRAGMA table_info(substations)")}
    if "backup_winter_mw" not in sub_cols:
        conn.execute("ALTER TABLE substations ADD COLUMN backup_winter_mw REAL")
        conn.commit()
    if "backup_summer_mw" not in sub_cols:
        conn.execute("ALTER TABLE substations ADD COLUMN backup_summer_mw REAL")
        conn.commit()
    audit_cols = {r[1] for r in conn.execute("PRAGMA table_info(admin_audit)")}
    if "undone" not in audit_cols:
        conn.execute("ALTER TABLE admin_audit ADD COLUMN undone INTEGER NOT NULL DEFAULT 0")
        conn.commit()
    if "undo_seq" not in audit_cols:
        conn.execute("ALTER TABLE admin_audit ADD COLUMN undo_seq INTEGER")
        conn.commit()
