"""Cover art: find the image for an id, resize it once and keep it in the cache folder."""
from __future__ import annotations

import hashlib
import io
import logging
import os
import uuid
import warnings
from pathlib import Path

from PIL import Image, ImageOps

from . import config, db, tags

log = logging.getLogger("zvuk.covers")

# Refuse absurdly large images (an uploaded file could hide a "decompression bomb" as its cover).
Image.MAX_IMAGE_PIXELS = 40_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)

MAX_SIZE = 1200


def _source(cover_id: str) -> tuple[str, str] | None:
    """('file'|'embedded', absolute path) for a cover id, or None."""
    con = db.get()
    root = config.cfg.music_dir

    def album_src(album_id):
        a = con.execute("SELECT cover_track_id, cover_path FROM albums WHERE id=?", (album_id,)).fetchone()
        if not a:
            return None
        if a["cover_track_id"]:
            t = con.execute("SELECT path FROM tracks WHERE id=?", (a["cover_track_id"],)).fetchone()
            if t:
                return "embedded", str(root / t["path"])
        if a["cover_path"]:
            return "file", str(root / a["cover_path"])
        return None

    if cover_id.startswith("al-"):
        return album_src(cover_id)
    if cover_id.startswith("tr-"):
        t = con.execute("SELECT path, has_cover, album_id FROM tracks WHERE id=?", (cover_id,)).fetchone()
        if not t:
            return None
        if t["has_cover"]:
            return "embedded", str(root / t["path"])
        return album_src(t["album_id"])
    if cover_id.startswith("ar-"):
        a = con.execute("SELECT cover_album_id FROM artists WHERE id=?", (cover_id,)).fetchone()
        return album_src(a["cover_album_id"]) if a and a["cover_album_id"] else None
    if cover_id.startswith("pl-"):
        rows = con.execute(
            "SELECT t.album_id FROM playlist_tracks p JOIN tracks t ON t.id=p.track_id "
            "WHERE p.playlist_id=? ORDER BY p.position LIMIT 20", (cover_id[3:],)).fetchall()
        for r in rows:
            src = album_src(r["album_id"])
            if src:
                return src
        return None
    if cover_id.startswith("dir-"):
        d = con.execute("SELECT path, cover_path FROM dirs WHERE id=?", (cover_id,)).fetchone()
        if not d:
            return None
        if d["cover_path"]:
            return "file", str(root / d["cover_path"])
        prefix = d["path"] + "/" if d["path"] else ""
        rows = con.execute("SELECT DISTINCT album_id FROM tracks WHERE dir_id=? OR substr(path, 1, ?)=? LIMIT 20",
                           (cover_id, len(prefix), prefix)).fetchall()
        for r in rows:
            src = album_src(r["album_id"])
            if src:
                return src
        return None
    return None


def render(kind: str, path: str, size: int, cache_key_extra: str = "") -> Path | None:
    """Return a cached JPEG of the cover in `path` scaled to fit size x size."""
    try:
        mtime = os.stat(path).st_mtime
    except OSError:
        return None
    size = max(32, min(size or MAX_SIZE, MAX_SIZE))
    key = hashlib.sha1(f"{path}|{mtime}|{size}|{cache_key_extra}".encode("utf-8", "surrogatepass")).hexdigest()
    out = config.cfg.cache_dir / "covers" / key[:2] / f"{key}.jpg"
    if out.exists():
        return out
    data = tags.extract_cover(path) if kind == "embedded" else None
    try:
        with (Image.open(io.BytesIO(data)) if data else Image.open(path)) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGBA")
                bg = Image.new("RGB", im.size, (20, 20, 24))
                bg.paste(im, mask=im.split()[-1])
                im = bg
            im.thumbnail((size, size), Image.LANCZOS)
            out.parent.mkdir(parents=True, exist_ok=True)
            tmp = out.with_suffix(f".{uuid.uuid4().hex}.tmp")  # requests for one cover can run side by side
            try:
                im.convert("RGB").save(tmp, "JPEG", quality=86, optimize=True)
                os.replace(tmp, out)
            finally:
                tmp.unlink(missing_ok=True)
    except Exception as exc:
        log.debug("Cover %s unreadable: %s", path, exc)
        return None
    return out


def get(cover_id: str, size: int) -> Path | None:
    src = _source(cover_id)
    if not src:
        return None
    return render(src[0], src[1], size)


def normalise_jpeg(data: bytes, max_size: int = 1200) -> bytes:
    """Validate an uploaded image and turn it into a reasonably sized JPEG (for embedding)."""
    with Image.open(io.BytesIO(data)) as im:
        im = ImageOps.exif_transpose(im)
        im = im.convert("RGB")
        im.thumbnail((max_size, max_size), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=90)
        return buf.getvalue()
