"""Settings, read once from environment variables (see README for the full list)."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

VERSION = "0.1.0"
API_VERSION = "1.16.1"  # Subsonic API version we report

DEFAULT_TRUSTED_PROXIES = "127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        raise SystemExit(f"{name} must be a whole number, got {raw!r}")


def _str(name: str, default: str) -> str:
    raw = os.environ.get(name, "").strip()
    return raw or default


@dataclass
class Settings:
    music_dir: Path
    data_dir: Path
    upload_dir: Path
    host: str = "0.0.0.0"
    port: int = 4747
    scan_interval_min: int = 60
    upload_max_mb: int = 100
    upload_pending_max_gb: int = 20
    admin_user: str = "admin"
    admin_password: str = ""
    trusted_proxies: str = DEFAULT_TRUSTED_PROXIES
    ffmpeg: str = "ffmpeg"
    session_days: int = 30
    log_level: str = "info"
    app_key: str = ""  # lets the owner's build machine upload the Android app; empty = uploading is off

    @property
    def db_path(self) -> Path:
        return self.data_dir / "zvuk.db"

    @property
    def cache_dir(self) -> Path:
        return self.data_dir / "cache"


def from_env() -> Settings:
    data_dir = Path(_str("ZVUK_DATA_DIR", "/data"))
    return Settings(
        music_dir=Path(_str("ZVUK_MUSIC_DIR", "/music")),
        data_dir=data_dir,
        upload_dir=Path(_str("ZVUK_UPLOAD_DIR", str(data_dir / "uploads"))),
        host=_str("ZVUK_HOST", "0.0.0.0"),
        port=_int("ZVUK_PORT", 4747),
        scan_interval_min=_int("ZVUK_SCAN_INTERVAL_MIN", 60),
        upload_max_mb=_int("ZVUK_UPLOAD_MAX_MB", 100),
        upload_pending_max_gb=_int("ZVUK_UPLOAD_PENDING_MAX_GB", 20),
        admin_user=_str("ZVUK_ADMIN_USER", "admin"),
        admin_password=os.environ.get("ZVUK_ADMIN_PASSWORD", ""),
        trusted_proxies=_str("ZVUK_TRUSTED_PROXIES", DEFAULT_TRUSTED_PROXIES),
        ffmpeg=_str("ZVUK_FFMPEG", "ffmpeg"),
        session_days=_int("ZVUK_SESSION_DAYS", 30),
        log_level=_str("ZVUK_LOG_LEVEL", "info").lower(),
        app_key=_str("ZVUK_APP_KEY", ""),
    )


# Set by app.create_app(); every module reads settings through this.
cfg: Settings = None  # type: ignore[assignment]
