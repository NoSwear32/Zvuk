"""JSON API under /api for the web player: login, account, admin pages, uploads and listening stats."""
from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse

from . import auth, config, covers, db, library, media, uploads
from .config import VERSION
from .scanner import scanner
from .subsonic import client_ip
from .tags import CONTENT_TYPES
from .util import iso, parse_bool

router = APIRouter(prefix="/api")


# ---------------------------------------------------------------- auth helpers
def _csrf(request: Request) -> None:
    """Cross-site pages cannot send custom headers, so requiring one blocks CSRF."""
    if request.method not in ("GET", "HEAD") and request.headers.get("x-zvuk-client") is None:
        raise HTTPException(403, "Missing X-Zvuk-Client header")


def current_user(request: Request):
    _csrf(request)
    user = auth.session_user(request.cookies.get(auth.SESSION_COOKIE))
    if user is None:
        raise HTTPException(401, "Not logged in")
    auth.touch_user(user["id"])
    return user


def admin_user(user=Depends(current_user)):
    if not user["is_admin"]:
        raise HTTPException(403, "Admins only")
    return user


def uploader(user=Depends(current_user)):
    if not (user["can_upload"] or user["is_admin"]):
        raise HTTPException(403, "You are not allowed to upload")
    return user


def _me(user) -> dict:
    return {"id": user["id"], "username": user["username"], "isAdmin": bool(user["is_admin"]),
            "canUpload": bool(user["can_upload"] or user["is_admin"]), "canDownload": bool(user["can_download"]),
            "version": VERSION, "transcoding": media.ffmpeg() is not None,
            "uploadMaxMb": config.cfg.upload_max_mb}


async def _json(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(400, "Expected a JSON body")
    if not isinstance(data, dict):
        raise HTTPException(400, "Expected a JSON object")
    return data


# ---------------------------------------------------------------- login / account
@router.post("/login")
async def login(request: Request):
    _csrf(request)
    data = await _json(request)
    username = str(data.get("username") or "").strip()[:64]
    password = str(data.get("password") or "")
    ip = client_ip(request)

    def work():
        if auth.login_blocked(ip, username):
            raise HTTPException(429, "Too many failed logins. Try again in 15 minutes.")
        user = auth.get_user(username) if username else None
        if user is None or not auth.check_password(user, password):
            auth.login_failed(ip, username)
            raise HTTPException(401, "Wrong username or password")
        auth.login_ok(ip, username)
        token = auth.create_session(user["id"], request.headers.get("user-agent", ""))
        return user, token

    user, token = await run_in_threadpool(work)
    resp = JSONResponse(_me(user))
    resp.set_cookie(auth.SESSION_COOKIE, token, max_age=config.cfg.session_days * 86400, httponly=True,
                    samesite="strict", secure=request.url.scheme == "https", path="/")
    return resp


@router.post("/logout")
def logout(request: Request):
    _csrf(request)
    auth.delete_session(request.cookies.get(auth.SESSION_COOKIE))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.SESSION_COOKIE, path="/")
    return resp


@router.get("/me")
def me(user=Depends(current_user)):
    return _me(user)


@router.post("/me/password")
async def change_password(request: Request, user=Depends(current_user)):
    data = await _json(request)

    def work():
        if not auth.check_password(user, str(data.get("current") or "")):
            raise HTTPException(400, "Current password is wrong")
        try:
            auth.set_password(user["id"], str(data.get("new") or ""))
        except auth.AuthError as e:
            raise HTTPException(400, str(e))
        auth.delete_other_sessions(user["id"], request.cookies.get(auth.SESSION_COOKIE))
    await run_in_threadpool(work)
    return {"ok": True}


# ---------------------------------------------------------------- users (admin)
def _user_row(r) -> dict:
    return {"id": r["id"], "username": r["username"], "isAdmin": bool(r["is_admin"]),
            "canUpload": bool(r["can_upload"]), "canDownload": bool(r["can_download"]),
            "created": r["created_at"], "lastSeen": r["last_seen"]}


@router.get("/users")
def list_users(user=Depends(admin_user)):
    return [_user_row(r) for r in db.get().execute("SELECT * FROM users ORDER BY username COLLATE NOCASE")]


@router.post("/users")
async def create_user(request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            uid = auth.create_user(str(data.get("username") or ""), str(data.get("password") or ""),
                                   is_admin=parse_bool(data.get("isAdmin")),
                                   can_upload=parse_bool(data.get("canUpload")),
                                   can_download=parse_bool(data.get("canDownload"), True))
        except auth.AuthError as e:
            raise HTTPException(400, str(e))
        return _user_row(auth.get_user_by_id(uid))
    return await run_in_threadpool(work)


@router.patch("/users/{user_id}")
async def update_user(user_id: int, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        target = auth.get_user_by_id(user_id)
        if not target:
            raise HTTPException(404, "User not found")
        con = db.get()
        with db.transaction(con):
            if "isAdmin" in data:
                make_admin = parse_bool(data["isAdmin"])
                if not make_admin and target["is_admin"]:
                    if target["id"] == user["id"]:
                        raise HTTPException(400, "You cannot remove your own admin rights")
                con.execute("UPDATE users SET is_admin=? WHERE id=?", (int(make_admin), user_id))
            for key, col in (("canUpload", "can_upload"), ("canDownload", "can_download")):
                if key in data:
                    con.execute(f"UPDATE users SET {col}=? WHERE id=?", (int(parse_bool(data[key])), user_id))
            if data.get("password"):
                try:
                    auth.set_password(user_id, str(data["password"]))
                except auth.AuthError as e:
                    raise HTTPException(400, str(e))
                if user_id != user["id"]:
                    con.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
        return _user_row(auth.get_user_by_id(user_id))
    return await run_in_threadpool(work)


@router.delete("/users/{user_id}")
def delete_user(user_id: int, user=Depends(admin_user)):
    if user_id == user["id"]:
        raise HTTPException(400, "You cannot delete your own account")
    if not auth.get_user_by_id(user_id):
        raise HTTPException(404, "User not found")
    db.get().execute("DELETE FROM users WHERE id=?", (user_id,))
    return {"ok": True}


# ---------------------------------------------------------------- library (admin)
@router.get("/library")
def library_status(user=Depends(current_user)):
    con = db.get()
    t = con.execute("SELECT COUNT(*) AS n, COALESCE(SUM(duration),0) AS d, COALESCE(SUM(size),0) AS s "
                    "FROM tracks").fetchone()
    return {
        "scanning": scanner.scanning, "count": scanner.count, "lastScan": scanner.last_scan,
        "lastError": scanner.last_error, "lastSummary": scanner.last_summary,
        "scanIntervalMin": config.cfg.scan_interval_min,
        "tracks": t["n"], "duration": round(t["d"]), "size": t["s"],
        "albums": con.execute("SELECT COUNT(*) FROM albums").fetchone()[0],
        "artists": con.execute("SELECT COUNT(*) FROM artists WHERE album_count > 0").fetchone()[0],
        "genres": con.execute("SELECT COUNT(DISTINCT genre COLLATE NOCASE) FROM track_genres").fetchone()[0],
        "pendingUploads": con.execute("SELECT COUNT(*) FROM uploads WHERE status='pending'").fetchone()[0],
    }


@router.post("/library/scan")
async def library_scan(request: Request, user=Depends(admin_user)):
    data = await _json(request)
    scanner.request(full=parse_bool(data.get("full")))
    return {"ok": True}


# ---------------------------------------------------------------- uploads
def _upload_error(e: uploads.UploadError):
    return HTTPException(e.status, str(e))


@router.put("/uploads")
async def upload_file(request: Request, name: str, batch: str = "", user=Depends(uploader)):
    try:
        name = uploads.check_name(name)
    except uploads.UploadError as e:
        raise _upload_error(e)
    limit = uploads.max_bytes()
    length = request.headers.get("content-length")
    if length and length.isdigit() and int(length) > limit:
        raise HTTPException(413, f"{name} is larger than {config.cfg.upload_max_mb} MB")
    left = await run_in_threadpool(uploads.quota_left, user["id"])
    if left <= 0 or (length and length.isdigit() and int(length) > left):
        raise HTTPException(413, "Your review queue is full. Wait until the admin reviewed your uploads.")
    tmp = uploads.new_tmp_path(uploads.extension(name))
    written = 0
    try:
        with open(tmp, "wb") as fh:
            async for chunk in request.stream():
                written += len(chunk)
                if written > limit or written > left:
                    raise HTTPException(413, f"{name} is larger than {config.cfg.upload_max_mb} MB "
                                             "or your review queue is full")
                fh.write(chunk)
        if written == 0:
            raise HTTPException(400, "Empty file")
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    batch_id = batch or uuid.uuid4().hex
    try:
        return await run_in_threadpool(uploads.register, tmp, name, user, batch_id)
    except uploads.UploadError as e:
        tmp.unlink(missing_ok=True)
        raise _upload_error(e)


@router.get("/uploads")
def list_uploads(scope: str = "mine", user=Depends(current_user)):
    if scope == "mine":
        return uploads.listing(None, user["id"])
    if not user["is_admin"]:
        raise HTTPException(403, "Admins only")
    if scope == "pending":
        return uploads.listing("pending", None, 2000)
    if scope == "done":
        return [u for u in uploads.listing(None, None, 500) if u["status"] != "pending"]
    raise HTTPException(400, "scope must be mine, pending or done")


def _visible_upload(upload_id: str, user):
    r = uploads.row(upload_id)
    if not r or (r["user_id"] != user["id"] and not user["is_admin"]):
        raise HTTPException(404, "Upload not found")
    return r


@router.get("/uploads/{upload_id}/audio")
def upload_audio(upload_id: str, user=Depends(current_user)):
    r = _visible_upload(upload_id, user)
    path = uploads.pending_dir() / r["stored_name"]
    if r["status"] != "pending" or not path.is_file():
        raise HTTPException(404, "File is no longer in the review folder")
    return FileResponse(path, media_type=CONTENT_TYPES.get(r["suffix"], "application/octet-stream"))


@router.get("/uploads/{upload_id}/cover")
def upload_cover(upload_id: str, size: int = 300, user=Depends(current_user)):
    r = _visible_upload(upload_id, user)
    path = uploads.pending_dir() / r["stored_name"]
    out = covers.render("embedded", str(path), size) if r["status"] == "pending" and path.is_file() else None
    if out is None:
        raise HTTPException(404, "No cover")
    return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@router.put("/uploads/{upload_id}/cover")
async def upload_set_cover(upload_id: str, request: Request, user=Depends(admin_user)):
    data = b""
    async for chunk in request.stream():
        data += chunk
        if len(data) > 15 * 1024 * 1024:
            raise HTTPException(413, "Image is larger than 15 MB")

    def work():
        try:
            jpeg = covers.normalise_jpeg(data)
        except Exception:
            raise HTTPException(400, "Not a valid image (use JPEG or PNG)")
        try:
            return uploads.set_cover(upload_id, jpeg)
        except uploads.UploadError as e:
            raise _upload_error(e)
        except ValueError as e:
            raise HTTPException(400, str(e))
    return await run_in_threadpool(work)


@router.patch("/uploads/{upload_id}")
async def upload_update(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.update_tags(upload_id, data.get("tags") or {})
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.post("/uploads/{upload_id}/approve")
async def upload_approve(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.approve(upload_id, user["username"], data.get("tags"))
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.post("/uploads/{upload_id}/reject")
async def upload_reject(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.reject(upload_id, user["username"], str(data.get("note") or ""))
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.delete("/uploads/{upload_id}")
def upload_withdraw(upload_id: str, user=Depends(current_user)):
    _visible_upload(upload_id, user)
    try:
        uploads.withdraw(upload_id)
    except uploads.UploadError as e:
        raise _upload_error(e)
    return {"ok": True}


@router.get("/years")
def years(user=Depends(current_user)):
    rows = db.get().execute("SELECT year, COUNT(*) AS n FROM albums WHERE year > 0 GROUP BY year ORDER BY year DESC")
    return [{"year": r["year"], "albums": r["n"]} for r in rows]


# ---------------------------------------------------------------- listening history and stats
@router.get("/history")
def history(limit: int = 100, offset: int = 0, user=Depends(current_user)):
    limit = max(1, min(limit, 500))
    con = db.get()
    rows = con.execute("SELECT track_id, played_at FROM plays WHERE user_id=? ORDER BY played_at DESC, id DESC "
                       "LIMIT ? OFFSET ?", (user["id"], limit, max(0, offset))).fetchall()
    songs = {s["id"]: s for s in library.songs_by_ids(con, user["id"], [r["track_id"] for r in rows])}
    return [{"playedAt": iso(r["played_at"]), "song": songs[r["track_id"]]} for r in rows if r["track_id"] in songs]


@router.get("/stats")
def stats(user=Depends(current_user)):
    con, uid = db.get(), user["id"]
    totals = con.execute(
        "SELECT COUNT(*) AS plays, COALESCE(SUM(t.duration), 0) AS secs, COUNT(DISTINCT p.track_id) AS songs "
        "FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id=?", (uid,)).fetchone()
    first = con.execute("SELECT MIN(played_at) FROM plays WHERE user_id=?", (uid,)).fetchone()[0]
    return {
        "plays": totals["plays"], "seconds": round(totals["secs"]), "distinctSongs": totals["songs"],
        "since": iso(first),
        "topSongs": library.songs(con, uid, "a.play_count > 0", (), "a.play_count DESC, a.last_played DESC", 25),
        "topAlbums": library.albums(con, uid, "a.play_count > 0", (), "a.play_count DESC", 12),
        "topArtists": library.artists(con, uid, "a.play_count > 0 AND ar.album_count > 0", (),
                                      "a.play_count DESC", 12),
    }
