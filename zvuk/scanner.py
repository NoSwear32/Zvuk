"""Walks the music folder, reads tags of new/changed files and rebuilds artists, albums and folders."""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from collections import Counter

from . import config, db, tags
from .util import make_id, norm, now, sort_name

log = logging.getLogger("zvuk.scanner")

UNKNOWN_ARTIST = "[Unknown Artist]"
UNKNOWN_ALBUM = "[Unknown Album]"
VARIOUS = "Various Artists"
IMAGE_EXTENSIONS = {"jpg", "jpeg", "png", "webp", "gif"}
COVER_NAMES = ("cover", "folder", "front", "album", "albumart", "albumartlarge")
SKIP_DIRS = {"@eaDir", "#recycle", "#snapshot", "lost+found", "$RECYCLE.BIN", "System Volume Information"}
SEP = "\x1f"

_LEADING_NUMBER = re.compile(r"^\s*\d{1,3}\s*[-._)\s]\s*")

TRACK_COLUMNS = (
    "id", "path", "dir_id", "mtime", "size", "title", "artist", "artist_id", "album_artist", "album_artist_id",
    "album", "album_id", "track", "disc", "year", "genres", "compilation", "duration", "bitrate", "samplerate",
    "channels", "bitdepth", "codec", "suffix", "has_cover", "lyrics", "created_at", "search", "sort_title",
)
_UPSERT = (
    f"INSERT INTO tracks({','.join(TRACK_COLUMNS)}) VALUES ({','.join('?' * len(TRACK_COLUMNS))}) "
    "ON CONFLICT(id) DO UPDATE SET "
    + ",".join(f"{c}=excluded.{c}" for c in TRACK_COLUMNS if c not in ("id", "created_at"))
)


def album_id_for(album_artist: str, album: str) -> str:
    return make_id("al", norm(album_artist) + SEP + norm(album))


def artist_id_for(name: str) -> str:
    return make_id("ar", norm(name))


def dir_id_for(rel_dir: str) -> str:
    return make_id("dir", rel_dir)


def _parent(rel: str) -> str:
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def _best_image(names: list[str]) -> str:
    by_stem = {n.rsplit(".", 1)[0].lower(): n for n in sorted(names)}
    for stem in COVER_NAMES:
        if stem in by_stem:
            return by_stem[stem]
    return sorted(names, key=str.lower)[0]


class Scanner:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._full_requested = False
        self._thread: threading.Thread | None = None
        self.scanning = False
        self.count = 0
        self.last_scan: int | None = None
        self.last_error: str | None = None
        self.last_summary: dict = {}
        self._edits: dict[str, dict] = {}

    # ------------------------------------------------------------ background thread
    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, name="zvuk-scanner", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def request(self, full: bool = False) -> None:
        """Ask the background thread to scan soon (returns at once)."""
        self._full_requested = self._full_requested or full
        self._wake.set()

    def _loop(self) -> None:
        interval = config.cfg.scan_interval_min * 60
        self._wake.set()  # scan once at startup
        while not self._stop.is_set():
            self._wake.wait(timeout=interval if interval > 0 else None)
            if self._stop.is_set():
                break
            self._wake.clear()
            full, self._full_requested = self._full_requested, False
            try:
                self.run(full)
            except Exception:
                log.exception("Library scan failed")

    # ------------------------------------------------------------ the scan itself
    def run(self, full: bool = False) -> dict:
        with self._lock:
            self.scanning = True
            self.count = 0
            started = time.monotonic()
            try:
                summary = self._scan(full)
                self.last_error = None
            except Exception as exc:
                self.last_error = str(exc)
                raise
            finally:
                self.scanning = False
                self.last_scan = now()
            summary["seconds"] = round(time.monotonic() - started, 1)
            self.last_summary = summary
            log.info("Scan finished: %s", summary)
            return summary

    def _scan(self, full: bool) -> dict:
        root = str(config.cfg.music_dir)
        if not os.path.isdir(root):
            raise RuntimeError(f"Music folder {root} does not exist or is not mounted")
        con = db.new_connection()
        try:
            self._load_edits(con)
            existing = {r["path"]: (r["mtime"], r["size"]) for r in con.execute("SELECT path, mtime, size FROM tracks")}
            seen: set[str] = set()
            dir_images: dict[str, str] = {}
            batch: list[tuple] = []
            added = updated = unreadable = 0
            ts = now()

            def on_error(err: OSError) -> None:
                log.warning("Cannot read %s: %s", err.filename, err.strerror)

            for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=on_error):
                dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS)
                rel_dir = os.path.relpath(dirpath, root)
                rel_dir = "" if rel_dir == "." else rel_dir.replace(os.sep, "/")
                images = []
                for name in filenames:
                    if name.startswith("."):
                        continue
                    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
                    if ext in IMAGE_EXTENSIONS:
                        images.append(name)
                        continue
                    if ext not in tags.AUDIO_EXTENSIONS:
                        continue
                    full_path = os.path.join(dirpath, name)
                    rel = f"{rel_dir}/{name}" if rel_dir else name
                    try:
                        rel.encode("utf-8")
                    except UnicodeEncodeError:
                        log.warning("Skipping file with an invalid (non UTF-8) name in %s", dirpath)
                        continue
                    try:
                        if os.path.islink(full_path):
                            continue
                        st = os.stat(full_path)
                    except OSError:
                        continue
                    seen.add(rel)
                    self.count += 1
                    old = existing.get(rel)
                    if old and not full and old[0] == st.st_mtime and old[1] == st.st_size:
                        continue
                    row, ok = self._track_row(full_path, rel, rel_dir, name, ext, st, ts)
                    unreadable += 0 if ok else 1
                    batch.append(row)
                    if old:
                        updated += 1
                    else:
                        added += 1
                    if len(batch) >= 200:
                        self._flush(con, batch)
                if images:
                    try:
                        [i.encode("utf-8") for i in images]
                        dir_images[rel_dir] = _best_image(images)
                    except UnicodeEncodeError:
                        pass
            self._flush(con, batch)

            missing = [p for p in existing if p not in seen]
            if existing and not seen:
                raise RuntimeError("The music folder looks empty, so nothing was removed from the library. "
                                   "Is the dataset mounted?")
            old_covers = {r["path"]: r["cover_path"] for r in con.execute("SELECT path, cover_path FROM dirs")}
            new_covers = {d: (f"{d}/{img}" if d else img) for d, img in dir_images.items()}
            unchanged = (not added and not updated and not missing and not full
                         and {k: v for k, v in old_covers.items() if v}
                         == {k: v for k, v in new_covers.items() if k in old_covers})
            with db.transaction(con):
                for i in range(0, len(missing), 500):
                    chunk = missing[i:i + 500]
                    con.execute(f"DELETE FROM tracks WHERE path IN ({','.join('?' * len(chunk))})", chunk)
                if not unchanged:
                    self._rebuild(con, dir_images)
                con.execute("INSERT INTO meta(key, value) VALUES ('last_scan', ?) "
                            "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(now()),))
            return {"files": len(seen), "added": added, "updated": updated, "removed": len(missing),
                    "unreadable": unreadable}
        finally:
            con.close()

    def _load_edits(self, con) -> None:
        self._edits = {r["path"]: json.loads(r["data"]) for r in con.execute("SELECT path, data FROM track_edits")}

    def apply_edit(self, rel: str) -> None:
        """Re-list one song after the admin edited it (waits for a running scan)."""
        with self._lock:
            con = db.new_connection()
            try:
                self._load_edits(con)
                full_path = os.path.join(str(config.cfg.music_dir), rel)
                name = rel.rsplit("/", 1)[-1]
                row, _ = self._track_row(full_path, rel, _parent(rel), name, name.rsplit(".", 1)[-1].lower(),
                                         os.stat(full_path), now())
                self._flush(con, [row])
                covers = {r["path"]: r["cover_path"].rsplit("/", 1)[-1]
                          for r in con.execute("SELECT path, cover_path FROM dirs WHERE cover_path IS NOT NULL")}
                with db.transaction(con):
                    self._rebuild(con, covers)
            finally:
                con.close()

    def _flush(self, con, batch: list[tuple]) -> None:
        if not batch:
            return
        with db.transaction(con):
            con.executemany(_UPSERT, batch)
        batch.clear()

    def _track_row(self, full_path, rel, rel_dir, name, ext, st, ts) -> tuple[tuple, bool]:
        ok = True
        try:
            t = tags.read(full_path)
        except ValueError as exc:
            log.warning("Unreadable tags in %s: %s", rel, exc)
            ok = False
            t = {"title": "", "artist": "", "albumartist": "", "album": "", "track": 0, "disc": 0, "year": 0,
                 "genres": [], "compilation": False, "lyrics": "", "duration": 0, "bitrate": 0, "samplerate": 0,
                 "channels": 0, "bitdepth": 0, "codec": "", "has_cover": False}
        t = {**t, **self._edits.get(rel, {})}
        stem = name.rsplit(".", 1)[0]
        title = t["title"] or _LEADING_NUMBER.sub("", stem) or stem
        artist = t["artist"] or UNKNOWN_ARTIST
        album_artist = t["albumartist"] or (VARIOUS if t["compilation"] else artist)
        album = t["album"] or UNKNOWN_ALBUM
        values = {
            "id": make_id("tr", rel), "path": rel, "dir_id": dir_id_for(rel_dir), "mtime": st.st_mtime,
            "size": st.st_size, "title": title, "artist": artist, "artist_id": artist_id_for(artist),
            "album_artist": album_artist, "album_artist_id": artist_id_for(album_artist), "album": album,
            "album_id": album_id_for(album_artist, album), "track": t["track"], "disc": t["disc"],
            "year": t["year"], "genres": SEP.join(t["genres"]), "compilation": int(t["compilation"]),
            "duration": t["duration"], "bitrate": t["bitrate"], "samplerate": t["samplerate"],
            "channels": t["channels"], "bitdepth": t["bitdepth"], "codec": t["codec"], "suffix": ext,
            "has_cover": int(t["has_cover"]), "lyrics": t["lyrics"], "created_at": ts,
            "search": norm(f"{title} {artist} {album} {album_artist}"), "sort_title": sort_name(title),
        }
        return tuple(values[c] for c in TRACK_COLUMNS), ok

    def _rebuild(self, con, dir_images: dict[str, str]) -> None:
        """Recreate albums, artists, folders and genres from the tracks table."""
        rows = con.execute(
            "SELECT id, path, title, artist, artist_id, album_artist, album_artist_id, album, album_id, year, "
            "genres, compilation, duration, has_cover, created_at FROM tracks ORDER BY album_id, disc, track, path"
        ).fetchall()

        # folders
        dirs: dict[str, tuple] = {}
        for r in rows:
            d = _parent(r["path"])
            while d not in dirs:
                parent = _parent(d) if d else None
                dirs[d] = (dir_id_for(d), dir_id_for(parent) if parent is not None else None,
                           d.rsplit("/", 1)[-1] if d else "Music",
                           (f"{d}/{dir_images[d]}" if d else dir_images[d]) if d in dir_images else None, d)
                if d == "":
                    break
                d = parent
        con.execute("DELETE FROM dirs")
        con.executemany("INSERT INTO dirs(id, parent_id, name, cover_path, path) VALUES (?,?,?,?,?)", dirs.values())

        # genres
        con.execute("DELETE FROM track_genres")
        con.executemany("INSERT OR IGNORE INTO track_genres(track_id, genre) VALUES (?,?)",
                        [(r["id"], g) for r in rows for g in r["genres"].split(SEP) if g])

        # albums
        albums: dict[str, dict] = {}
        for r in rows:
            a = albums.get(r["album_id"])
            if a is None:
                a = albums[r["album_id"]] = {
                    "name": r["album"], "artist": r["album_artist"], "artist_id": r["album_artist_id"],
                    "years": Counter(), "genres": Counter(), "count": 0, "duration": 0.0,
                    "created": r["created_at"], "compilation": 0, "cover_track": None, "cover_path": None,
                }
            a["count"] += 1
            a["duration"] += r["duration"] or 0
            a["created"] = min(a["created"], r["created_at"])
            a["compilation"] |= r["compilation"]
            if r["year"]:
                a["years"][r["year"]] += 1
            first_genre = r["genres"].split(SEP)[0]
            if first_genre:
                a["genres"][first_genre] += 1
            if a["cover_track"] is None and r["has_cover"]:
                a["cover_track"] = r["id"]
            if a["cover_path"] is None:
                d = _parent(r["path"])
                if d in dir_images:
                    a["cover_path"] = f"{d}/{dir_images[d]}" if d else dir_images[d]
        con.execute("DELETE FROM albums")
        con.executemany(
            "INSERT INTO albums(id, name, artist, artist_id, year, genre, song_count, duration, compilation, "
            "cover_track_id, cover_path, created_at, search, sort_name, artist_sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [(aid, a["name"], a["artist"], a["artist_id"], max(a["years"]) if a["years"] else 0,
              a["genres"].most_common(1)[0][0] if a["genres"] else "", a["count"], a["duration"], a["compilation"],
              a["cover_track"], a["cover_path"], a["created"], norm(f"{a['name']} {a['artist']}"),
              sort_name(a["name"]), sort_name(a["artist"]))
             for aid, a in albums.items()])

        # artists (album artists get albums; track artists get songs)
        artists: dict[str, dict] = {}
        for r in rows:
            for aid, name in ((r["album_artist_id"], r["album_artist"]), (r["artist_id"], r["artist"])):
                if aid not in artists:
                    artists[aid] = {"name": name, "albums": set(), "songs": 0, "cover": None, "cover_year": -1}
            artists[r["album_artist_id"]]["albums"].add(r["album_id"])
            artists[r["artist_id"]]["songs"] += 1
        for aid, a in artists.items():
            for alb in a["albums"]:
                info = albums[alb]
                if info["cover_track"] or info["cover_path"]:
                    year = max(info["years"]) if info["years"] else 0
                    if year > a["cover_year"]:
                        a["cover"], a["cover_year"] = alb, year
        con.execute("DELETE FROM artists")
        con.executemany(
            "INSERT INTO artists(id, name, sort_name, search, album_count, song_count, cover_album_id) VALUES (?,?,?,?,?,?,?)",
            [(aid, a["name"], sort_name(a["name"]), norm(a["name"]), len(a["albums"]), a["songs"], a["cover"])
             for aid, a in artists.items()])


scanner = Scanner()
