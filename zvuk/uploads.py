"""User uploads: files wait in a review area until an admin approves (tags written, file moved
into the music folder as Artist/Album/NN Title.ext) or rejects them (file deleted)."""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import uuid
import zipfile
import zlib
from lzma import LZMAError
from pathlib import Path, PurePosixPath

from . import config, db, online, tags
from .scanner import UNKNOWN_ALBUM, artist_id_for, scanner
from .util import now, safe_component, sort_name, to_int

log = logging.getLogger("zvuk.uploads")

MB = 1024 * 1024
ALLOWED = tags.UPLOAD_EXTENSIONS | {"zip"}
REQUIRED = ("title", "artist", "album")


class UploadError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def pending_dir() -> Path:
    return config.cfg.upload_dir / "pending"


def tmp_dir() -> Path:
    return config.cfg.upload_dir / "tmp"


def ensure_dirs() -> None:
    pending_dir().mkdir(parents=True, exist_ok=True)
    tmp_dir().mkdir(parents=True, exist_ok=True)
    for leftover in tmp_dir().iterdir():  # half-finished uploads from before a restart
        try:
            leftover.unlink()
        except OSError:
            pass


def max_bytes() -> int:
    return config.cfg.upload_max_mb * MB


def quota_left(user_id: int) -> int:
    used = db.get().execute("SELECT COALESCE(SUM(size), 0) FROM uploads WHERE user_id=? AND status='pending'",
                            (user_id,)).fetchone()[0]
    return config.cfg.upload_pending_max_gb * 1024 * MB - used


def extension(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def check_name(name: str) -> str:
    name = PurePosixPath((name or "").replace("\\", "/")).name.strip()
    if not name:
        raise UploadError("Missing file name")
    if extension(name) not in ALLOWED:
        raise UploadError(f"{name}: only {', '.join(sorted(ALLOWED))} files can be uploaded")
    return name[:255]


def new_tmp_path(ext: str) -> Path:
    return tmp_dir() / f"{uuid.uuid4().hex}.{ext}"


# ---------------------------------------------------------------- registering received files
_TRACKNO = re.compile(r"^\s*(\d{1,3})\s*([-._)])?\s+")
_JUNK = re.compile(r"[\(\[]\s*(?:official[^)\]]*|(?:music |lyrics? )?video|lyrics?|audio|hd|hq|4k|visuali[sz]er|"
                   r"\d{2,3}\s*kbps|www\.[^)\]]*)\s*[\)\]]", re.IGNORECASE)
_YEAR = re.compile(r"[\(\[]\s*((?:19|20)\d\d)\s*[\)\]]")


# what download sites and video rippers leave behind in names
_SITE = re.compile(r"[\(\[]?\s*\b(?:www\.)?[\w-]+\.(?:com|net|cc|org|to|io)\b\s*[\)\]]?", re.IGNORECASE)
_VIDEO_ID = re.compile(r"\s*\[(?=[\w-]{11}\])[\w-][^\]\s]*?[A-Z0-9_][^\]]*\]\s*$")
_LEFTOVER = re.compile(r"(?:\.(?:mp3|flac|m4a|ogg|oga|opus|wav)|(?:\s+(?:HD|HQ|\d{2,3}\s*kbps))+)\s*$", re.IGNORECASE)
_DASH = r"\s+[-\u2013\u2014]\s+"


def _strip_junk(text: str) -> str:
    s = _VIDEO_ID.sub("", text)
    s = _SITE.sub(" ", _JUNK.sub(" ", s.replace("_", " ")))
    s = _LEFTOVER.sub("", " ".join(s.split()))
    return s.strip(" -\u2013\u2014")


def clean_title(title: str, artist: str = "") -> str:
    """The song's name without rippers' junk and without the artist repeated in front or behind."""
    s = _strip_junk(title)
    if artist:
        name = re.escape(artist)
        s = re.sub(rf"^(?:\d{{1,3}}\s*[-._)]\s*)?{name}{_DASH}|{_DASH}{name}$", "", s, flags=re.IGNORECASE)
    return s or title


def guess_from_name(stem: str, loose: bool = False) -> dict:
    """'03 - Artist - Title' -> {'track': 3, 'artist': 'Artist', 'title': 'Title'}
    `loose` (the admin asked for a guess) also splits 'Artist-Title' without spaces."""
    out: dict = {}
    s = _strip_junk(stem)
    m = _YEAR.search(s)
    if m:
        out["year"] = int(m.group(1))
        s = s[:m.start()] + " " + s[m.end():]
    s = " ".join(s.replace("–", " - ").replace("—", " - ").split())
    m = _TRACKNO.match(s)
    # "12 Song" is track 12, but in "50 Cent - Song" the number belongs to the artist
    if m and (m.group(2) or m.group(1).startswith("0") or " - " not in s[m.end():]):
        out["track"] = int(m.group(1))
        s = s[m.end():]
    parts = [p.strip() for p in re.split(r"\s+-\s+", s) if p.strip()]
    if loose and len(parts) == 1 and parts[0].count("-") == 1:
        parts = [p.strip() for p in parts[0].split("-") if p.strip()]
    # 'Artist - 03 - Title' and 'Artist - Album - 03 - Title'
    for i in range(1, len(parts) - 1):
        if parts[i].isdigit() and len(parts[i]) <= 3:
            out["track"] = int(parts[i])
            if i > 1:
                out["album"] = " - ".join(parts[1:i])
            parts = [parts[0], " - ".join(parts[i + 1:])]
            break
    if len(parts) >= 2:
        out["artist"] = parts[0]
        out["title"] = " - ".join(parts[1:])
    elif parts:
        out["title"] = parts[0]
    return out


def register_audio(path: Path, original_name: str, user, batch_id: str) -> dict:
    """Read a received audio file and add it to the review list. Deletes the file if unreadable."""
    ext = extension(original_name)
    try:
        info = tags.read(path)
    except ValueError:
        path.unlink(missing_ok=True)
        raise UploadError(f"{original_name}: not a readable audio file")
    values = {
        "title": info["title"], "artist": info["artist"], "albumartist": info["albumartist"],
        "album": info["album"], "track": info["track"] or "", "disc": info["disc"] or "",
        "year": info["year"] or "", "genre": "; ".join(info["genres"]),
    }
    guessed = []
    stem = original_name.rsplit(".", 1)[0]
    tag_title = values["title"]
    if _strip_junk(tag_title).casefold() == _strip_junk(stem).casefold():
        values["title"] = ""  # the tag only repeats the file name, so read the name properly
    for key, val in guess_from_name(stem).items():
        if not values.get(key):
            values[key] = val
            guessed.append(key)
    # 'Artist-Title' without spaces is only split when the library knows that artist
    left, _, right = values["title"].partition("-")
    if not values["artist"] and right.strip() and db.get().execute(
            "SELECT 1 FROM artists WHERE id=?", (artist_id_for(left),)).fetchone():
        values["artist"], values["title"] = left.strip(), right.strip()
        guessed.append("artist")
    values["title"] = clean_title(values["title"], values["artist"])
    if values["title"] != tag_title and "title" not in guessed:
        guessed.append("title")
    upload_id = uuid.uuid4().hex
    stored = f"{upload_id}.{ext}"
    shutil.move(str(path), pending_dir() / stored)
    db.get().execute(
        "INSERT INTO uploads(id, user_id, username, batch_id, original_name, stored_name, size, suffix, duration, "
        "bitrate, tags, guessed, has_cover, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (upload_id, user["id"], user["username"], batch_id[:64], original_name, stored,
         (pending_dir() / stored).stat().st_size, ext, info["duration"], info["bitrate"], json.dumps(values),
         json.dumps(guessed), int(info["has_cover"]), now()))
    log.info("%s uploaded %s", user["username"], original_name)
    return get(upload_id)


def register(path: Path, original_name: str, user, batch_id: str) -> dict:
    """Handle one received file (audio or zip). Returns {'uploads': [...], 'errors': [...]}."""
    if extension(original_name) != "zip":
        return {"uploads": [register_audio(path, original_name, user, batch_id)], "errors": []}
    created, errors = [], []
    budget = quota_left(user["id"])
    try:
        with zipfile.ZipFile(path) as z:
            members = [m for m in z.infolist() if not m.is_dir()]
            if len(members) > 2000:
                raise UploadError("Zip has too many files")
            for m in members:
                inner = m.filename.replace("\\", "/")
                name = PurePosixPath(inner).name
                if not name or name.startswith(".") or "__MACOSX" in inner:
                    continue
                ext = extension(name)
                if ext not in tags.UPLOAD_EXTENSIONS:
                    if ext not in ("jpg", "jpeg", "png", "txt", "nfo", "cue", "log", "m3u", "m3u8", "pdf", "sfv"):
                        errors.append(f"{name}: skipped (not an allowed audio format)")
                    continue
                if m.flag_bits & 0x1:
                    errors.append(f"{name}: skipped (password protected)")
                    continue
                if m.file_size > max_bytes():
                    errors.append(f"{name}: skipped (larger than {config.cfg.upload_max_mb} MB)")
                    continue
                out = new_tmp_path(ext)
                written = 0
                try:
                    with z.open(m) as src, open(out, "wb") as dst:
                        while chunk := src.read(MB):
                            written += len(chunk)
                            if written > max_bytes() or written > budget:
                                raise UploadError("too large")
                            dst.write(chunk)
                except UploadError:
                    out.unlink(missing_ok=True)
                    errors.append(f"{name}: skipped (too large or upload quota full)")
                    continue
                except (zipfile.BadZipFile, zlib.error, LZMAError, OSError, RuntimeError, EOFError) as exc:
                    out.unlink(missing_ok=True)
                    errors.append(f"{name}: skipped ({exc})")
                    continue
                budget -= written
                try:
                    created.append(register_audio(out, name, user, batch_id))
                except UploadError as exc:
                    errors.append(str(exc))
    except zipfile.BadZipFile:
        raise UploadError(f"{original_name}: not a valid zip file")
    finally:
        path.unlink(missing_ok=True)
    if not created and not errors:
        errors.append(f"{original_name}: no audio files inside")
    return {"uploads": created, "errors": errors}


# ---------------------------------------------------------------- listing
def target_path(values: dict, suffix: str) -> str:
    artist = safe_component(values.get("albumartist") or values.get("artist") or "", "Unknown Artist")
    album = safe_component(values.get("album") or "", "Unknown Album")
    track, disc = to_int(values.get("track")), to_int(values.get("disc"))
    prefix = f"{disc}-{track:02d} " if track and disc > 1 else (f"{track:02d} " if track else "")
    name = safe_component(prefix + (values.get("title") or ""), "Untitled", 180)
    return f"{artist}/{album}/{name}.{suffix}"


def duplicates(values: dict) -> list[dict]:
    if not values.get("title") or not values.get("artist"):
        return []
    rows = db.get().execute(
        "SELECT id, path, album, bitrate, suffix FROM tracks WHERE artist_id=? AND sort_title=? LIMIT 5",
        (artist_id_for(values["artist"]), sort_name(values["title"]))).fetchall()
    return [dict(r) for r in rows]


def check_song(title: str, artist: str) -> dict:
    """Is this song in the library? {'full': title and artist both match, 'artists': others with this title}.
    Case, accents and a leading article are ignored."""
    if not title.strip():
        raise UploadError("Fill in a title first")
    rows = db.get().execute("SELECT artist FROM tracks WHERE sort_title=? ORDER BY artist",
                            (sort_name(title),)).fetchall()
    wanted = sort_name(artist)
    if wanted and any(sort_name(r["artist"]) == wanted for r in rows):
        return {"full": True, "artists": []}
    return {"full": False, "artists": list(dict.fromkeys(r["artist"] for r in rows))}


def artist_matches(name: str) -> list[dict]:
    """Library artists with this name (ignoring case, accents and a leading article) and their albums."""
    if not name:
        return []
    con = db.get()
    out = []
    for a in con.execute("SELECT id, name FROM artists WHERE sort_name=? ORDER BY name LIMIT 5",
                         (sort_name(name),)).fetchall():
        albums = con.execute("SELECT name, artist, year FROM albums WHERE artist_id=? AND name<>? ORDER BY sort_name",
                             (a["id"], UNKNOWN_ALBUM)).fetchall()
        out.append({"name": a["name"],
                    "albums": [{"name": x["name"], "albumArtist": x["artist"], "year": x["year"]} for x in albums]})
    return out


def to_dict(r) -> dict:
    values = json.loads(r["tags"])
    d = {
        "id": r["id"], "user": r["username"], "batch": r["batch_id"], "originalName": r["original_name"],
        "size": r["size"], "suffix": r["suffix"], "duration": round(r["duration"] or 0), "bitrate": r["bitrate"],
        "tags": values, "guessed": json.loads(r["guessed"]), "hasCover": bool(r["has_cover"]),
        "status": r["status"], "stage": r["stage"], "note": r["note"], "finalPath": r["final_path"], "created": r["created_at"],
        "reviewedAt": r["reviewed_at"], "reviewedBy": r["reviewed_by"],
    }
    d["state"] = {"pending": r["stage"], "approved": "accepted"}.get(r["status"], r["status"])
    if r["status"] == "pending":
        d["target"] = target_path(values, r["suffix"])
        d["duplicates"] = duplicates(values)
        d["userId"] = r["user_id"]
        d["artistMatches"] = artist_matches(values.get("artist", ""))
        stem = r["original_name"].rsplit(".", 1)[0]
        d["nameGuess"] = guess = guess_from_name(stem, loose=True)
        current = values.get("title", "")
        if current and "title" not in d["guessed"]:  # queued before titles were cleaned on upload, or a junk tag
            if _strip_junk(current).casefold() == _strip_junk(stem).casefold():
                current_clean = guess_from_name(stem).get("title", current)
            else:
                current_clean = current
            guess["title"] = clean_title(current_clean, values.get("artist", ""))
            d["staleTitle"] = guess["title"] != current
    elif r["status"] == "approved" and r["final_path"]:
        t = db.get().execute("SELECT album_id FROM tracks WHERE path=?", (r["final_path"],)).fetchone()
        d["albumId"] = t["album_id"] if t else None  # null until the scan has picked the file up
    return d


def get(upload_id: str) -> dict | None:
    r = db.get().execute("SELECT * FROM uploads WHERE id=?", (upload_id,)).fetchone()
    return to_dict(r) if r else None


def row(upload_id: str):
    return db.get().execute("SELECT * FROM uploads WHERE id=?", (upload_id,)).fetchone()


def listing(status: str | None, user_id: int | None, limit: int = 500) -> list[dict]:
    where, params = [], []
    if status:
        where.append("status=?")
        params.append(status)
    if user_id is not None:
        where.append("user_id=?")
        params.append(user_id)
    sql = "SELECT * FROM uploads" + (" WHERE " + " AND ".join(where) if where else "")
    order = " ORDER BY created_at, batch_id, original_name" if status == "pending" else " ORDER BY created_at DESC"
    rows = db.get().execute(sql + order + " LIMIT ?", (*params, limit)).fetchall()
    return [to_dict(r) for r in rows]


# ---------------------------------------------------------------- review actions (admin)
def clean_tags(values: dict) -> dict:
    if not isinstance(values, dict):
        raise UploadError("Tags must be an object")
    out = {}
    for k in tags.TAG_FIELDS:
        v = values.get(k, "")
        v = "" if v is None else str(v).encode("utf-8", "replace").decode().strip()  # half a surrogate pair cannot be sent back
        if k in ("track", "disc", "year"):
            v = to_int(v) or ""
        out[k] = v if isinstance(v, int) else v[:300]
    return out


def _pending(upload_id: str):
    r = row(upload_id)
    if not r:
        raise UploadError("Upload not found", 404)
    if r["status"] != "pending":
        raise UploadError("This upload was already reviewed", 409)
    return r


def update_tags(upload_id: str, values: dict) -> dict:
    _pending(upload_id)
    db.get().execute("UPDATE uploads SET tags=? WHERE id=?", (json.dumps(clean_tags(values)), upload_id))
    return get(upload_id)


def set_cover(upload_id: str, jpeg: bytes) -> dict:
    r = _pending(upload_id)
    path = pending_dir() / r["stored_name"]
    tags.write(path, json.loads(r["tags"]), cover_jpeg=jpeg)
    db.get().execute("UPDATE uploads SET has_cover=1, size=? WHERE id=?", (path.stat().st_size, upload_id))
    return get(upload_id)


def remove_cover(upload_id: str) -> dict:
    r = _pending(upload_id)
    path = pending_dir() / r["stored_name"]
    tags.remove_cover(path)
    db.get().execute("UPDATE uploads SET has_cover=?, size=? WHERE id=?",
                     (int(tags.read(path)["has_cover"]), path.stat().st_size, upload_id))
    return get(upload_id)


def lookup(upload_id: str, artist: str, title: str) -> list[dict]:
    r = _pending(upload_id)
    artist, title = artist.strip()[:300], title.strip()[:300]
    if not title:
        raise UploadError("Fill in a title first")
    try:
        return online.search(artist, title, r["duration"] or 0)
    except online.LookupFailed as exc:
        raise UploadError(str(exc), 502)


def _free_destination(dest: Path) -> Path:
    if not dest.exists():
        return dest
    for n in range(2, 1000):
        candidate = dest.with_name(f"{dest.stem} ({n}){dest.suffix}")
        if not candidate.exists():
            return candidate
    raise UploadError("Too many files with the same name in the target folder")


def _move(src: Path, dest: Path) -> None:
    try:
        os.replace(src, dest)  # same filesystem
    except OSError:
        shutil.copyfile(src, dest)  # different dataset: copy content only (no chmod, ZFS ACLs stay intact)
        src.unlink()


def _requester_name(r, requester) -> str | None:
    """Name for "Requested by". None = the uploader; 0 = nobody (the song counts as from Zvuk)."""
    user_id = r["user_id"] if requester is None else to_int(requester, -1)
    if requester is not None and user_id == 0:
        return None
    user = db.get().execute("SELECT name FROM users WHERE id=?", (user_id,)).fetchone()
    if not user and requester is not None:
        raise UploadError("The chosen requester no longer exists")
    return user["name"] if user and user["name"] else r["username"]


def approve(upload_id: str, reviewer: str, values: dict | None = None, requester=None) -> dict:
    r = _pending(upload_id)
    added_by = _requester_name(r, requester)
    current = clean_tags(values) if values is not None else json.loads(r["tags"])
    missing = [k for k in REQUIRED if not current.get(k)]
    if missing:
        raise UploadError(f"Please fill in: {', '.join(missing)}")
    src = pending_dir() / r["stored_name"]
    if not src.is_file():
        raise UploadError("The uploaded file is missing from the review folder", 410)
    music = config.cfg.music_dir
    if not music.is_dir():
        raise UploadError("Music folder is not available", 500)
    rel = target_path(current, r["suffix"])
    try:
        tags.write(src, current)
        dest = music / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest = _free_destination(dest)
        _move(src, dest)
    except PermissionError:
        raise UploadError("No permission to write into the music folder. Give the app's user write access "
                          "to the music dataset (see README).", 500)
    except (OSError, ValueError) as exc:
        raise UploadError(f"Could not approve: {exc}", 500)
    final = dest.relative_to(music).as_posix()
    con = db.get()
    con.execute("DELETE FROM track_edits WHERE path=?", (final,))  # left over from a deleted file
    con.execute("UPDATE uploads SET status='approved', tags=?, final_path=?, reviewed_at=?, reviewed_by=? "
                "WHERE id=?", (json.dumps(current), final, now(), reviewer, upload_id))
    if added_by:
        con.execute("INSERT OR REPLACE INTO track_sources(path, added_by) VALUES (?,?)", (final, added_by))
    else:  # a deleted file may have left a row for this path
        con.execute("DELETE FROM track_sources WHERE path=?", (final,))
    log.info("%s approved %s -> %s", reviewer, r["original_name"], final)
    scanner.request()
    return get(upload_id)


def reject(upload_id: str, reviewer: str, note: str = "") -> dict:
    r = _pending(upload_id)
    db.get().execute("UPDATE uploads SET status='rejected', note=?, reviewed_at=?, reviewed_by=? WHERE id=?",
                     ((note or "")[:500], now(), reviewer, upload_id))
    (pending_dir() / r["stored_name"]).unlink(missing_ok=True)  # only once the rejection is recorded
    log.info("%s rejected %s", reviewer, r["original_name"])
    return get(upload_id)


STAGES = ("awaiting", "checking", "working")


def set_stage(upload_id: str, stage: str) -> dict:
    if stage not in STAGES:
        raise UploadError("Stage must be awaiting, checking or working")
    _pending(upload_id)
    db.get().execute("UPDATE uploads SET stage=? WHERE id=?", (stage, upload_id))
    return get(upload_id)


def withdraw(upload_id: str) -> None:
    r = _pending(upload_id)
    (pending_dir() / r["stored_name"]).unlink(missing_ok=True)
    db.get().execute("DELETE FROM uploads WHERE id=?", (upload_id,))
