"""Sending audio (original file or converted on the fly with ffmpeg), downloads and cover images."""
from __future__ import annotations

import asyncio
import logging
import shutil
from pathlib import Path

from fastapi.responses import FileResponse, StreamingResponse

from . import config, covers, library
from .tags import CONTENT_TYPES

log = logging.getLogger("zvuk.media")

# format -> (ffmpeg codec, container, content type, default kbps, max kbps)
TRANSCODE = {
    "mp3": ("libmp3lame", "mp3", "audio/mpeg", 192, 320),
    "opus": ("libopus", "ogg", "audio/ogg", 128, 256),
    "ogg": ("libvorbis", "ogg", "audio/ogg", 160, 320),
    "aac": ("aac", "adts", "audio/aac", 192, 320),
}
_SAME = {"mp3": {"mp3"}, "opus": {"opus"}, "ogg": {"ogg", "oga"}, "aac": {"aac"}}

_ffmpeg_path: str | None | bool = False  # False = not looked up yet


def ffmpeg() -> str | None:
    global _ffmpeg_path
    if _ffmpeg_path is False:
        _ffmpeg_path = shutil.which(config.cfg.ffmpeg)
        if not _ffmpeg_path:
            log.warning("ffmpeg not found (%s): songs will always be sent in their original format", config.cfg.ffmpeg)
    return _ffmpeg_path or None


def _file(ctx, track_id: str):
    from .subsonic import not_found
    row = ctx.con.execute("SELECT * FROM tracks WHERE id=?", (track_id,)).fetchone()
    if not row:
        raise not_found("Song")
    root = config.cfg.music_dir.resolve()
    path = (root / row["path"]).resolve()
    if root not in path.parents or not path.is_file():
        raise not_found("File")
    return row, path


def plan(fmt: str, max_kbps: int, suffix: str, bitrate: int) -> tuple[str, int] | None:
    """Decide whether to convert: returns (format, kbps) or None for the original file."""
    fmt = (fmt or "").lower()
    if fmt == "raw":
        return None
    if fmt in TRANSCODE:
        _, _, _, default, top = TRANSCODE[fmt]
        kbps = min(max_kbps or default, top)
        if suffix in _SAME[fmt] and (not max_kbps or (bitrate and bitrate <= max_kbps)):
            return None
        return fmt, max(48 if fmt == "ogg" else 32, kbps)  # Vorbis cannot encode stereo below that
    if max_kbps and bitrate > max_kbps:
        return "mp3", max(32, min(max_kbps, 320))
    return None


def stream(ctx):
    row, path = _file(ctx, ctx.req("id"))
    target = plan(ctx.get("format") or "", ctx.int("maxBitRate", 0, 0), row["suffix"], row["bitrate"])
    if target and not ffmpeg():
        target = None
    if not target:
        return FileResponse(path, media_type=CONTENT_TYPES.get(row["suffix"], "application/octet-stream"),
                            headers={"Cache-Control": "private, max-age=3600"})
    offset = ctx.int("timeOffset", 0, 0)
    return transcode(path, target[0], target[1], offset, row["duration"])


def transcode(path: Path, fmt: str, kbps: int, offset: int = 0, duration: float = 0) -> StreamingResponse:
    codec, container, ctype, _, _ = TRANSCODE[fmt]
    args = [ffmpeg(), "-nostdin", "-v", "error"]
    if offset:
        args += ["-ss", str(offset)]
    args += ["-i", str(path), "-map", "0:a:0", "-vn", "-map_metadata", "-1", "-c:a", codec, "-b:a", f"{kbps}k"]
    if fmt == "opus":
        args += ["-vbr", "on"]
    elif fmt == "ogg":
        args += ["-ar", "44100", "-ac", "2"]  # Vorbis refuses many bitrates for mono or low-rate sources
    args += ["-f", container, "pipe:1"]

    async def body():
        proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL,
                                                    stdin=asyncio.subprocess.DEVNULL)
        try:
            while True:
                chunk = await proc.stdout.read(64 * 1024)
                if not chunk:
                    break
                yield chunk
            await proc.wait()
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    headers = {"Cache-Control": "no-store", "Accept-Ranges": "none"}
    if duration:
        headers["X-Content-Duration"] = f"{max(0.0, duration - offset):.2f}"
    return StreamingResponse(body(), media_type=ctype, headers=headers)


def download(ctx):
    from .subsonic import SubsonicError
    if not ctx.user["can_download"]:
        raise SubsonicError(50, "You are not allowed to download")
    row, path = _file(ctx, ctx.req("id"))
    return FileResponse(path, media_type=CONTENT_TYPES.get(row["suffix"], "application/octet-stream"),
                        filename=path.name)


def cover(ctx):
    from .subsonic import not_found
    cover_id = ctx.req("id")
    if cover_id.startswith("pl-") and not library.visible_playlist(ctx.con, cover_id, ctx.uid):
        raise not_found("Cover")
    out = covers.get(cover_id, ctx.int("size", 0, 0, 2000))
    if out is None:
        raise not_found("Cover")
    return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


