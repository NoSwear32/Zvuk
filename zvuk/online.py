"""Matching an upload to a known song through the MusicBrainz text search. Only the artist and title are sent."""
from __future__ import annotations

import json
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .util import to_int

URL = "https://musicbrainz.org/ws/2/recording"
USER_AGENT = "Zvuk/1.0 ( https://github.com/NoSwear32/Zvuk )"
_lock = threading.Lock()
_last = 0.0


class LookupFailed(Exception):
    pass


def _phrase(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _fetch(query: str) -> dict:
    global _last
    request = Request(f"{URL}?{urlencode({'query': query, 'fmt': 'json', 'limit': 100})}",
                      headers={"User-Agent": USER_AGENT})
    with _lock:  # MusicBrainz allows one request per second
        for attempt in (1, 2, 3):
            time.sleep(max(0.0, _last + 1.1 * attempt - time.monotonic()))
            try:
                with urlopen(request, timeout=8) as response:
                    return json.load(response)
            except (URLError, OSError, ValueError) as exc:
                busy = isinstance(exc, HTTPError) and exc.code == 503  # "busy", usually gone seconds later
                if not busy or attempt == 3:
                    raise LookupFailed("MusicBrainz did not answer. Try again in a moment.") from exc
            finally:
                _last = time.monotonic()


def _credit(item: dict) -> str:
    return "".join(c.get("name", "") + c.get("joinphrase", "") for c in item.get("artist-credit") or [])


def _release_rank(release: dict) -> tuple:
    """Official studio albums first, then the earliest."""
    group = release.get("release-group") or {}
    return (release.get("status") != "Official", bool(group.get("secondary-types")),
            group.get("primary-type") != "Album", release.get("date") or "9999")


def _match(recording: dict) -> dict:
    release = min(recording.get("releases") or [{}], key=_release_rank)
    tracks = ((release.get("media") or [{}])[0]).get("track") or [{}]
    album_artist = _credit(release)
    return {
        "title": recording.get("title", ""), "artist": _credit(recording),
        "albumartist": album_artist if album_artist != _credit(recording) else "",
        "album": release.get("title", ""), # the song's first release, because the listed album is often a later reissue
        "year": to_int((recording.get("first-release-date") or release.get("date") or "")[:4]) or "",
        "track": to_int(tracks[0].get("number")) or "",
        "duration": round((recording.get("length") or 0) / 1000), "score": to_int(recording.get("score")),
        "note": recording.get("disambiguation", ""),  # "live, 1986 ..." or "karaoke version"
    }


def search(artist: str, title: str, duration: float = 0) -> list[dict]:
    """Up to 5 likely songs, best first: score, a length close to the upload's, then plain studio releases."""
    query = f"recording:{_phrase(title)}" + (f" AND artist:{_phrase(artist)}" if artist else "")

    def rank(recording: dict) -> tuple:
        length = (recording.get("length") or 0) / 1000
        return (-to_int(recording.get("score")), bool(duration and (not length or abs(length - duration) > 7)),
                bool(recording.get("disambiguation")),  # live, demo, karaoke ...
                _release_rank(min(recording.get("releases") or [{}], key=_release_rank)))

    unique: dict = {}
    for m in map(_match, sorted(_fetch(query).get("recordings") or [], key=rank)):
        unique.setdefault((m["title"].lower(), m["artist"].lower(), m["album"].lower()), m)
    return list(unique.values())[:5]
