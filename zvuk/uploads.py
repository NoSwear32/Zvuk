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
from pathlib import Path, PurePosixPath

from . import config, db, tags
from .scanner import artist_id_for, scanner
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
_TRACKNO = re.compile(r"^\s*(\d{1,3})\s*[-._)]?\s+")


def guess_from_name(stem: str) -> dict:
    """'03 - Artist - Title' -> {'track': 3, 'artist': 'Artist', 'title': 'Title'}"""
    out: dict = {}
    s = stem.replace("_", " ")
    m = _TRACKNO.match(s)
    if m:
        out["track"] = int(m.group(1))
        s = s[m.end():]
    parts = [p.strip() for p in re.split(r"\s+-\s+", s) if p.strip()]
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
    for key, val in guess_from_name(original_name.rsplit(".", 1)[0]).items():
        if not values.get(key):
            values[key] = val
            guessed.append(key)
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
                except (zipfile.BadZipFile, OSError, RuntimeError, EOFError) as exc:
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
    out = {}
    for k in tags.TAG_FIELDS:
        v = values.get(k, "")
        v = "" if v is None else str(v).strip()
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


def approve(upload_id: str, reviewer: str, values: dict | None = None) -> dict:
    r = _pending(upload_id)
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
    owner = con.execute("SELECT name FROM users WHERE id=?", (r["user_id"],)).fetchone()
    con.execute("UPDATE uploads SET status='approved', tags=?, final_path=?, reviewed_at=?, reviewed_by=? "
                "WHERE id=?", (json.dumps(current), final, now(), reviewer, upload_id))
    con.execute("INSERT OR REPLACE INTO track_sources(path, added_by) VALUES (?,?)",
                (final, (owner["name"] if owner and owner["name"] else r["username"])))
    log.info("%s approved %s -> %s", reviewer, r["original_name"], final)
    scanner.request()
    return get(upload_id)


def reject(upload_id: str, reviewer: str, note: str = "") -> dict:
    r = _pending(upload_id)
    (pending_dir() / r["stored_name"]).unlink(missing_ok=True)
    db.get().execute("UPDATE uploads SET status='rejected', note=?, reviewed_at=?, reviewed_by=? WHERE id=?",
                     ((note or "")[:500], now(), reviewer, upload_id))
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
