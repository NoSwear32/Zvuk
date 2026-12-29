"""Builds the web application: Subsonic API, web API and the web player files."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import auth, config, db, media, subsonic, uploads, webapi
from .config import VERSION
from .scanner import scanner

log = logging.getLogger("zvuk")
STATIC = Path(__file__).parent / "static"

SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"same-origin"),
    (b"x-frame-options", b"DENY"),
    (b"content-security-policy",
     b"default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; "
     b"script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
]


class SecurityHeaders:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        static = scope["path"].startswith("/static/")

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                names = {k.lower() for k, _ in message.get("headers", [])}
                extra = [h for h in SECURITY_HEADERS if h[0] not in names]
                if static and b"cache-control" not in names:
                    extra.append((b"cache-control", b"no-cache"))  # revalidate, so updates show up at once
                message["headers"] = list(message.get("headers", [])) + extra
            await send(message)

        await self.app(scope, receive, send_with_headers)


def prepare(settings: config.Settings) -> None:
    config.cfg = settings
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.cache_dir.mkdir(parents=True, exist_ok=True)
    db.init()
    auth.ensure_admin()
    uploads.ensure_dirs()
    if not settings.music_dir.is_dir():
        log.error("Music folder %s does not exist. Mount your music dataset there.", settings.music_dir)


def create_app(settings: config.Settings | None = None, start_scanner: bool = True) -> FastAPI:
    settings = settings or config.from_env()
    prepare(settings)

    @asynccontextmanager
    async def lifespan(app):
        if start_scanner:
            scanner.start()
        log.info("Zvuk %s ready on port %s, music folder %s, ffmpeg %s", VERSION, settings.port,
                 settings.music_dir, "found" if media.ffmpeg() else "NOT found (no transcoding)")
        yield
        scanner.stop()

    app = FastAPI(title="Zvuk", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None,
                  openapi_url=None)
    app.add_middleware(SecurityHeaders)
    app.include_router(subsonic.router)
    app.include_router(webapi.router)

    @app.exception_handler(OverflowError)  # a number too big for the database
    @app.exception_handler(UnicodeEncodeError)  # half of a surrogate pair in a JSON string
    def impossible_value(request, exc):
        return JSONResponse({"detail": "Invalid value"}, status_code=400)

    index_html = (STATIC / "index.html").read_text("utf-8").replace("{{VERSION}}", VERSION)

    @app.get("/", include_in_schema=False)
    def index():
        return HTMLResponse(index_html, headers={"Cache-Control": "no-cache"})

    @app.get("/healthz", include_in_schema=False)
    def health():
        return JSONResponse({"ok": True, "version": VERSION})

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app
