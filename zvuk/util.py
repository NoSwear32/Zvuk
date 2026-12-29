"""Small helpers shared by every module."""
from __future__ import annotations

import hashlib
import re
import time
import unicodedata
from datetime import datetime, timezone

# Letters that NFKD does not split into base letter + accent.
_EXTRA = str.maketrans({
    "đ": "d", "Đ": "d", "ß": "ss", "æ": "ae", "Æ": "ae", "ø": "o", "Ø": "o",
    "ł": "l", "Ł": "l", "œ": "oe", "Œ": "oe", "þ": "th", "Þ": "th",
})

IGNORED_ARTICLES = "The El La Los Las Le Les Os As O A"
_ARTICLES = tuple(a.lower() + " " for a in IGNORED_ARTICLES.split())


def now() -> int:
    return int(time.time())


def make_id(prefix: str, key: str) -> str:
    """Stable id from a key, so ids survive rescans (stars, plays, playlists keep working)."""
    return f"{prefix}-{hashlib.sha1(key.encode('utf-8', 'surrogatepass')).hexdigest()[:16]}"


def norm(text: str | None) -> str:
    """Lowercase, accent-free, single-spaced text for searching and sorting (č→c, đ→d ...)."""
    s = (text or "").translate(_EXTRA)
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return " ".join(s.casefold().split())


def sort_name(name: str | None) -> str:
    n = norm(name)
    for art in _ARTICLES:
        if n.startswith(art) and len(n) > len(art):
            return n[len(art):]
    return n


def index_letter(name: str | None) -> str:
    c = sort_name(name)[:1].upper()
    return c if c.isascii() and c.isalpha() else "#"


def iso(ts: float | int | None) -> str | None:
    if not ts:
        return None
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def to_int(value, default: int = 0) -> int:
    """'3/12' -> 3, '2019-05-01' -> 2019, garbage (and numbers too big to be a tag) -> default."""
    if value is None:
        return default
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value if abs(value) < 2**31 else default
    m = re.match(r"\s*(\d+)", str(value))
    return int(m.group(1)) if m and len(m.group(1)) < 10 else default


def parse_bool(value, default: bool = False) -> bool:
    if value is None or value == "":
        return default
    return str(value).strip().lower() in ("1", "true", "yes", "on")


_BAD_PATH_CHARS = re.compile(r'[\x00-\x1f<>:"/\\|?*]')


def safe_component(text: str, fallback: str, max_len: int = 120) -> str:
    """Turn a tag value into a safe single folder/file name."""
    s = _BAD_PATH_CHARS.sub("_", text or "").strip().strip(".").strip()
    s = " ".join(s.split())
    if len(s.encode("utf-8")) > max_len:
        s = s.encode("utf-8")[:max_len].decode("utf-8", "ignore").rstrip(" .")
    return s or fallback
