"""Reading and writing audio tags and embedded cover art with mutagen."""
from __future__ import annotations

import base64
import io
import os
import re
from pathlib import Path

import mutagen
from mutagen.apev2 import APEv2
from mutagen.asf import ASFTags
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK
from mutagen.mp4 import MP4Cover, MP4Tags
from mutagen._vorbis import VComment

from .util import to_int

AUDIO_EXTENSIONS = {
    "mp3", "flac", "ogg", "oga", "opus", "m4a", "m4b", "mp4", "aac", "wav", "aif", "aiff",
    "wma", "ape", "wv", "mpc", "dsf",
}
CONTENT_TYPES = {
    "mp3": "audio/mpeg", "flac": "audio/flac", "ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg",
    "m4a": "audio/mp4", "m4b": "audio/mp4", "mp4": "audio/mp4", "aac": "audio/aac", "wav": "audio/wav",
    "aif": "audio/aiff", "aiff": "audio/aiff", "wma": "audio/x-ms-wma", "ape": "audio/x-ape",
    "wv": "audio/x-wavpack", "mpc": "audio/x-musepack", "dsf": "audio/x-dsf",
}
# Formats that may be uploaded: all can carry tags that Zvuk can write.
UPLOAD_EXTENSIONS = {"mp3", "flac", "m4a", "ogg", "oga", "opus", "wav"}

TAG_FIELDS = ("title", "artist", "albumartist", "album", "track", "disc", "year", "genre")

_GENRE_SPLIT = re.compile(r"\s*[;/]\s*")


def split_genres(text: str) -> list[str]:
    """'Pop; Folk' -> ['Pop', 'Folk'], without repeats."""
    out: list[str] = []
    for part in _GENRE_SPLIT.split(text):
        part = part.strip()
        if part and part.lower() not in (x.lower() for x in out):
            out.append(part)
    return out


# ---------------------------------------------------------------- reading
def _text(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    if hasattr(v, "value"):  # ASF attribute
        return str(v.value)
    return str(v)


def _values(tags, kind: str, names) -> list[str]:
    """All non-empty values of the first tag name (from `names`) present in `tags`."""
    for name in names:
        try:
            if kind == "id3":
                frames = tags.getall(name)
                vals = [str(t) for f in frames for t in getattr(f, "text", [])]
            else:
                raw = tags.get(name)
                if raw is None:
                    continue
                if not isinstance(raw, list):
                    raw = [raw]
                vals = []
                for item in raw:
                    if kind == "mp4" and isinstance(item, tuple):  # trkn / disk
                        vals.append(str(item[0]))
                    elif kind == "ape":
                        vals.extend(str(item).split("\x00"))
                    else:
                        vals.append(_text(item))
        except (KeyError, ValueError, TypeError):
            continue
        vals = [v.strip() for v in vals if v and str(v).strip()]
        if vals:
            return vals
    return []


_NAMES = {
    "id3": {
        "title": ["TIT2"], "artist": ["TPE1"], "albumartist": ["TPE2"], "album": ["TALB"],
        "track": ["TRCK"], "disc": ["TPOS"], "year": ["TDRC", "TYER", "TDOR", "TORY"], "genre": ["TCON"],
        "compilation": ["TCMP"],
    },
    "mp4": {
        "title": ["\xa9nam"], "artist": ["\xa9ART"], "albumartist": ["aART"], "album": ["\xa9alb"],
        "track": ["trkn"], "disc": ["disk"], "year": ["\xa9day"], "genre": ["\xa9gen"],
        "compilation": ["cpil"], "lyrics": ["\xa9lyr"],
    },
    "vorbis": {
        "title": ["title"], "artist": ["artist"], "albumartist": ["albumartist", "album artist", "album_artist"],
        "album": ["album"], "track": ["tracknumber"], "disc": ["discnumber"],
        "year": ["date", "year", "originaldate"], "genre": ["genre"], "compilation": ["compilation"],
        "lyrics": ["lyrics", "unsyncedlyrics"],
    },
    "ape": {
        "title": ["Title"], "artist": ["Artist"], "albumartist": ["Album Artist", "AlbumArtist"],
        "album": ["Album"], "track": ["Track"], "disc": ["Disc"], "year": ["Year", "Date"], "genre": ["Genre"],
        "compilation": ["Compilation"], "lyrics": ["Lyrics"],
    },
    "asf": {
        "title": ["Title"], "artist": ["Author"], "albumartist": ["WM/AlbumArtist"], "album": ["WM/AlbumTitle"],
        "track": ["WM/TrackNumber"], "disc": ["WM/PartOfSet"], "year": ["WM/Year"], "genre": ["WM/Genre"],
        "lyrics": ["WM/Lyrics"],
    },
}


def _kind(tags) -> str | None:
    if isinstance(tags, ID3):
        return "id3"
    if isinstance(tags, MP4Tags):
        return "mp4"
    if isinstance(tags, VComment):
        return "vorbis"
    if isinstance(tags, APEv2):
        return "ape"
    if isinstance(tags, ASFTags):
        return "asf"
    return None


def read(path: str | Path) -> dict:
    """Everything Zvuk needs to know about one audio file. Raises ValueError if unreadable."""
    try:
        f = mutagen.File(path)
    except Exception as exc:  # mutagen raises many different errors for broken files
        raise ValueError(f"cannot read: {exc}") from exc
    if f is None:
        raise ValueError("not a recognised audio file")
    info = f.info
    tags = f.tags
    kind = _kind(tags) if tags is not None else None

    def vals(field):
        names = _NAMES.get(kind, {}).get(field) if kind else None
        return _values(tags, kind, names) if names else []

    def one(field):
        v = vals(field)
        return v[0] if v else ""

    genres: list[str] = []
    if kind == "id3":
        for fr in tags.getall("TCON"):
            genres.extend(fr.genres)  # decodes ID3v1 numeric genres like "(17)"
    else:
        genres = vals("genre")
    split = split_genres(";".join(genres))

    lyrics = ""
    if kind == "id3":
        for fr in tags.getall("USLT"):
            if str(fr.text).strip():
                lyrics = str(fr.text)
                break
    else:
        lyrics = "\n".join(vals("lyrics"))

    comp = one("compilation").lower()
    length = float(getattr(info, "length", 0) or 0)
    bitrate = int(getattr(info, "bitrate", 0) or 0)
    if not bitrate and length > 0:
        bitrate = int(os.path.getsize(path) * 8 / length)

    return {
        "title": one("title"),
        "artist": ", ".join(vals("artist")),
        "albumartist": ", ".join(vals("albumartist")),
        "album": one("album"),
        "track": to_int(one("track")),
        "disc": to_int(one("disc")),
        "year": to_int(one("year")),
        "genres": split,
        "compilation": comp in ("1", "true", "yes"),
        "lyrics": lyrics[:50000],
        "duration": length,
        "bitrate": round(bitrate / 1000),
        "samplerate": int(getattr(info, "sample_rate", 0) or 0),
        "channels": int(getattr(info, "channels", 0) or 0),
        "bitdepth": int(getattr(info, "bits_per_sample", 0) or 0),
        "codec": str(getattr(info, "codec", "") or ""),
        "has_cover": _cover_data(f) is not None,
    }


# ---------------------------------------------------------------- cover art
def _cover_data(f) -> bytes | None:
    tags = f.tags
    pics: list[tuple[int, bytes]] = []  # (picture type, data); type 3 = front cover
    try:
        if isinstance(f, FLAC):
            pics += [(p.type, p.data) for p in f.pictures]
        if tags is None:
            pass
        elif isinstance(tags, ID3):
            pics += [(fr.type, fr.data) for fr in tags.getall("APIC")]
        elif isinstance(tags, MP4Tags):
            pics += [(3, bytes(c)) for c in tags.get("covr", [])]
        elif isinstance(tags, VComment):
            for b64 in tags.get("metadata_block_picture", []):
                try:
                    p = Picture(base64.b64decode(b64))
                    pics.append((p.type, p.data))
                except Exception:
                    continue
            for b64 in tags.get("coverart", []):
                try:
                    pics.append((3, base64.b64decode(b64)))
                except Exception:
                    continue
        elif isinstance(tags, APEv2):
            item = tags.get("Cover Art (Front)")
            if item is not None:
                raw = bytes(item.value)
                pics.append((3, raw.split(b"\x00", 1)[1] if b"\x00" in raw[:256] else raw))
        elif isinstance(tags, ASFTags):
            for v in tags.get("WM/Picture", []):
                raw = bytes(v.value)
                # type(1) size(4) mime(utf16 z) desc(utf16 z) data
                try:
                    pos = 5
                    for _ in range(2):
                        while raw[pos:pos + 2] != b"\x00\x00":
                            pos += 2
                        pos += 2
                    pics.append((raw[0], raw[pos:]))
                except IndexError:
                    continue
    except Exception:
        return None
    pics = [p for p in pics if p[1]]
    if not pics:
        return None
    pics.sort(key=lambda p: 0 if p[0] == 3 else 1)
    return pics[0][1]


def extract_cover(path: str | Path) -> bytes | None:
    try:
        f = mutagen.File(path)
    except Exception:
        return None
    return _cover_data(f) if f is not None else None


# ---------------------------------------------------------------- writing (uploads only)
def write(path: str | Path, values: dict, cover_jpeg: bytes | None = None) -> None:
    """Write the review form's tags (and optionally a new front cover) into the file."""
    f = mutagen.File(path)
    if f is None:
        raise ValueError("not a recognised audio file")
    if f.tags is None:
        f.add_tags()
    tags = f.tags
    v = {k: str(values.get(k) or "").strip() for k in TAG_FIELDS}
    for k in ("track", "disc", "year"):
        v[k] = str(to_int(v[k])) if to_int(v[k]) else ""

    if isinstance(tags, ID3):
        frames = {"title": TIT2, "artist": TPE1, "albumartist": TPE2, "album": TALB, "track": TRCK,
                  "disc": TPOS, "year": TDRC, "genre": TCON}
        for key, cls in frames.items():
            tags.delall(cls.__name__)
            if v[key]:
                tags.add(cls(encoding=3, text=[v[key]]))
        if cover_jpeg:
            tags.delall("APIC")
            tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=cover_jpeg))
    elif isinstance(tags, MP4Tags):
        simple = {"title": "\xa9nam", "artist": "\xa9ART", "albumartist": "aART", "album": "\xa9alb",
                  "year": "\xa9day", "genre": "\xa9gen"}
        for key, atom in simple.items():
            if v[key]:
                tags[atom] = [v[key]]
            else:
                tags.pop(atom, None)
        for key, atom in (("track", "trkn"), ("disc", "disk")):
            if v[key]:
                tags[atom] = [(int(v[key]), 0)]
            else:
                tags.pop(atom, None)
        if cover_jpeg:
            tags["covr"] = [MP4Cover(cover_jpeg, imageformat=MP4Cover.FORMAT_JPEG)]
    elif isinstance(tags, VComment):
        names = {"title": "title", "artist": "artist", "albumartist": "albumartist", "album": "album",
                 "track": "tracknumber", "disc": "discnumber", "year": "date", "genre": "genre"}
        for key, name in names.items():
            for alias in ([name, "album artist", "album_artist"] if key == "albumartist" else [name]):
                if alias in tags:
                    del tags[alias]
            if v[key]:
                tags[name] = [v[key]]
        if cover_jpeg:
            pic = _picture(cover_jpeg)
            if isinstance(f, FLAC):
                f.clear_pictures()
                f.add_picture(pic)
            else:  # Ogg Vorbis / Opus keep pictures inside the comments
                for alias in ("metadata_block_picture", "coverart", "coverartmime"):
                    if alias in tags:
                        del tags[alias]
                tags["metadata_block_picture"] = [base64.b64encode(pic.write()).decode("ascii")]
    else:
        raise ValueError("this file type does not support writing tags")
    f.save()


def remove_cover(path: str | Path) -> None:
    """Delete every embedded picture from a file (uploads only)."""
    f = mutagen.File(path)
    if f is None:
        raise ValueError("not a recognised audio file")
    tags = f.tags
    if isinstance(f, FLAC):
        f.clear_pictures()  # FLAC can carry pictures here and in the comments below
    if isinstance(tags, ID3):
        tags.delall("APIC")
    elif isinstance(tags, MP4Tags):
        tags.pop("covr", None)
    elif isinstance(tags, VComment):
        for name in ("metadata_block_picture", "coverart", "coverartmime"):
            if name in tags:
                del tags[name]
    f.save()


def _picture(jpeg: bytes) -> Picture:
    from PIL import Image
    with Image.open(io.BytesIO(jpeg)) as im:
        w, h = im.size
    pic = Picture()
    pic.type = 3
    pic.mime = "image/jpeg"
    pic.desc = "Cover"
    pic.width, pic.height, pic.depth = w, h, 24
    pic.data = jpeg
    return pic
