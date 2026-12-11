"""Generates tiny but valid audio files with tags, so tests need no real music."""
from __future__ import annotations

import io
import math
import struct
import wave
from pathlib import Path

from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TRCK, USLT, TCMP
from PIL import Image

MP3_FRAME = b"\xff\xfb\x90\x64" + b"\x00" * 413  # MPEG1 layer 3, 128 kbps, 44.1 kHz, 417 bytes


def jpeg(color=(200, 30, 30), size=(64, 64)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "JPEG")
    return buf.getvalue()


def make_mp3(path: Path, seconds: float = 3, **tags) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = int(seconds * 44100 / 1152)
    path.write_bytes(MP3_FRAME * frames)
    id3 = ID3()
    mapping = {"title": TIT2, "artist": TPE1, "albumartist": TPE2, "album": TALB, "track": TRCK, "year": TDRC,
               "genre": TCON}
    for key, cls in mapping.items():
        if key in tags:
            id3.add(cls(encoding=3, text=[str(tags[key])]))
    if tags.get("compilation"):
        id3.add(TCMP(encoding=3, text=["1"]))
    if tags.get("lyrics"):
        id3.add(USLT(encoding=3, lang="eng", desc="", text=tags["lyrics"]))
    if tags.get("cover"):
        id3.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="", data=tags["cover"]))
    id3.save(path)
    return path


def make_flac(path: Path, seconds: float = 3, **tags) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    rate, channels, bps = 44100, 2, 16
    total = int(seconds * rate)
    info = struct.pack(">HH", 4096, 4096) + (0).to_bytes(3, "big") + (0).to_bytes(3, "big")
    packed = (rate << 44) | ((channels - 1) << 41) | ((bps - 1) << 36) | total
    info += packed.to_bytes(8, "big") + b"\x00" * 16
    path.write_bytes(b"fLaC" + bytes([0x80]) + len(info).to_bytes(3, "big") + info)
    f = FLAC(path)
    f.add_tags()
    for key, val in tags.items():
        if key == "cover":
            p = Picture()
            p.type, p.mime, p.data = 3, "image/jpeg", val
            f.add_picture(p)
        else:
            f[{"track": "tracknumber", "year": "date"}.get(key, key)] = [str(val)]
    f.save()
    return path


def make_wav(path: Path, seconds: float = 2) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(22050)
        w.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(i / 10))) for i in range(int(22050 * seconds))))
    return path


def build_library(root: Path) -> None:
    red, blue = jpeg((200, 30, 30)), jpeg((30, 30, 200))
    make_mp3(root / "Dino Merlin" / "Hotel Nacional" / "01 Ruža.mp3", title="Ruža", artist="Dino Merlin",
             album="Hotel Nacional", track=1, year=2014, genre="Pop", cover=red)
    make_mp3(root / "Dino Merlin" / "Hotel Nacional" / "02 Ćevapi.mp3", title="Ćevapi", artist="Dino Merlin",
             album="Hotel Nacional", track=2, year=2014, genre="Pop; Folk",
             lyrics="[00:01.00]Prvi red\n[00:02.50]Drugi red")
    make_flac(root / "The Band" / "Live" / "01 Opening.flac", title="Opening", artist="The Band",
              albumartist="The Band", album="Live", track=1, year=1999, genre="Rock")
    (root / "The Band" / "Live" / "cover.jpg").write_bytes(blue)
    make_flac(root / "The Band" / "Live" / "02 Closing.flac", title="Closing", artist="The Band",
              albumartist="The Band", album="Live", track=2, year=1999, genre="Rock/Blues", cover=red)
    make_mp3(root / "Mix" / "01.mp3", title="Hit", artist="Someone", album="Summer Mix", compilation=True,
             genre="Pop")
    make_mp3(root / "loose - file.mp3")  # no tags at all
