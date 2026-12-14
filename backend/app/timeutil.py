"""Time helpers. All timestamps are naive local time (Europe/Paris) stored as 'YYYY-MM-DDTHH:MM'.

That format sorts lexicographically, so SQL string comparisons work.
TODO (ask EDF): confirm the timezone used in their history DB and works export.
"""
import os
import re
from datetime import datetime

FMT = "%Y-%m-%dT%H:%M"
_FORMATS = [
    "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d",
    "%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M", "%d/%m/%Y", "%d-%m-%Y %H:%M", "%d-%m-%Y",
]
_TZ_SUFFIX = re.compile(r"(Z|[+-]\d{2}:\d{2})$")


def parse_ts(value) -> datetime:
    if isinstance(value, datetime):
        return value.replace(second=0, microsecond=0, tzinfo=None)
    if value is None:
        raise ValueError("Date manquante")
    s = str(value).strip()
    if "T" in s or " " in s:
        s = _TZ_SUFFIX.sub("", s).split(".")[0]
    for f in _FORMATS:
        try:
            return datetime.strptime(s, f)
        except ValueError:
            pass
    raise ValueError(f"Date illisible : {value!r}")


def fmt(dt: datetime) -> str:
    return dt.strftime(FMT)


def now() -> datetime:
    """Reference 'now' that splits history from forecast.
    Override with the APP_NOW env var or "time.now" in config/app.config.json (demos, tests)."""
    from .config import settings  # local import: config imports nothing from here
    v = os.environ.get("APP_NOW") or settings()["time"].get("now")
    return parse_ts(v) if v else datetime.now().replace(second=0, microsecond=0)
