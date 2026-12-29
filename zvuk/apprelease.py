"""The Android app this server offers: one APK in the data folder, its version in the file name."""
from __future__ import annotations

import re
import zipfile
from pathlib import Path

from . import config

MAX_BYTES = 100 * 1024 * 1024
_NAME = re.compile(r"^zvuk-(\d+)-([0-9A-Za-z.-]{1,20})\.apk$")


class ReleaseError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def folder() -> Path:
    return config.cfg.data_dir / "app"


def current() -> tuple[int, str, Path] | None:
    """(version code, version name, file) of the app on offer."""
    found = []
    if folder().is_dir():
        for path in folder().iterdir():
            m = _NAME.match(path.name)
            if m:
                found.append((int(m.group(1)), m.group(2), path))
    return max(found) if found else None


def check_version(code: int, name: str) -> None:
    if not 0 < code < 2**31 or not _NAME.match(f"zvuk-{code}-{name}.apk"):
        raise ReleaseError("Bad version number or name")
    have = current()
    if have and code < have[0]:
        raise ReleaseError(f"The server already has the newer version {have[1]}", 409)


def publish(tmp: Path, code: int, name: str) -> None:
    """Puts the uploaded file in place and removes the older versions."""
    check_version(code, name)
    try:
        with zipfile.ZipFile(tmp) as z:
            z.getinfo("AndroidManifest.xml")
    except (zipfile.BadZipFile, KeyError):
        raise ReleaseError("This is not an Android app file")
    dest = folder() / f"zvuk-{code}-{name}.apk"
    tmp.replace(dest)
    for old in folder().glob("*.apk"):
        if old != dest:
            old.unlink(missing_ok=True)
