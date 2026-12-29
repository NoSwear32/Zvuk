"""JSON API under /api for the web player: login, account, admin pages, uploads and listening stats."""
from __future__ import annotations

import hmac
import json
import re
import uuid
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse

from . import apprelease, auth, config, covers, db, library, media, uploads
from .config import VERSION
from .scanner import scanner
from .subsonic import client_ip
from .tags import CONTENT_TYPES, split_genres
from .util import index_letter, iso, now, parse_bool

router = APIRouter(prefix="/api")


# ---------------------------------------------------------------- auth helpers
def _csrf(request: Request) -> None:
    """Cross-site pages cannot send custom headers, so requiring one blocks CSRF."""
    if request.method not in ("GET", "HEAD") and request.headers.get("x-zvuk-client") is None:
        raise HTTPException(403, "Missing X-Zvuk-Client header")


def any_user(request: Request):
    """Logged in, even if the password still has to be changed."""
    _csrf(request)
    user = auth.session_user(request.cookies.get(auth.SESSION_COOKIE))
    if user is None:
        raise HTTPException(401, "Not logged in")
    auth.touch_user(user["id"])
    return user


def current_user(user=Depends(any_user)):
    if user["must_change_password"]:
        raise HTTPException(403, "Please set a new password first")
    return user


def admin_user(user=Depends(current_user)):
    if not user["is_admin"]:
        raise HTTPException(403, "Admins only")
    return user


def uploader(user=Depends(current_user)):
    if not (user["can_upload"] or user["is_admin"]):
        raise HTTPException(403, "You are not allowed to upload")
    return user


def suggester(user=Depends(current_user)):
    if not (user["can_suggest"] or user["is_admin"]):
        raise HTTPException(403, "You do not have access to suggestions")
    return user


def _me(user) -> dict:
    return {"id": user["id"], "username": user["username"], "name": user["name"] or user["username"],
            "isAdmin": bool(user["is_admin"]),
            "canUpload": bool(user["can_upload"] or user["is_admin"]), "canDownload": bool(user["can_download"]),
            "canSuggest": bool(user["can_suggest"] or user["is_admin"]),
            "mustChangePassword": bool(user["must_change_password"]),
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
        if user["locked"]:
            raise HTTPException(403, "This account is locked. Ask the admin.")
        token = auth.create_session(user["id"], request.headers.get("user-agent", ""))
        return user, token

    user, token = await run_in_threadpool(work)
    return _logged_in(request, user, token)


def _logged_in(request: Request, user, token: str) -> JSONResponse:
    resp = JSONResponse(_me(user))
    resp.set_cookie(auth.SESSION_COOKIE, token, max_age=config.cfg.session_days * 86400, httponly=True,
                    samesite="strict", secure=request.url.scheme == "https", path="/")
    return resp


@router.post("/invite/check")
async def invite_check(request: Request):
    """Login page, step 1 of 'log in with a key': is the key valid, and whose is it?"""
    _csrf(request)
    data = await _json(request)
    ip = client_ip(request)

    def work():
        if auth.ip_limiter.blocked(ip):
            raise HTTPException(429, "Too many failed attempts. Try again in 15 minutes.")
        inv = auth.find_invite(str(data.get("key") or ""))
        if inv is None:
            auth.ip_limiter.fail(ip)
            raise HTTPException(400, "This key is not valid or has expired. Ask the admin for a new one.")
        return {"name": inv["name"], "expires": inv["expires_at"]}
    return await run_in_threadpool(work)


@router.post("/invite/redeem")
async def invite_redeem(request: Request):
    """Step 2: choose a username and password; the account is created and logged in."""
    _csrf(request)
    data = await _json(request)
    ip = client_ip(request)

    def work():
        if auth.ip_limiter.blocked(ip):
            raise HTTPException(429, "Too many failed attempts. Try again in 15 minutes.")
        key = str(data.get("key") or "")
        if auth.find_invite(key) is None:
            auth.ip_limiter.fail(ip)
        try:
            uid = auth.redeem_invite(key, str(data.get("username") or ""), str(data.get("password") or ""))
        except auth.AuthError as e:
            raise HTTPException(400, str(e))
        token = auth.create_session(uid, request.headers.get("user-agent", ""))
        return auth.get_user_by_id(uid), token

    user, token = await run_in_threadpool(work)
    return _logged_in(request, user, token)


@router.post("/logout")
def logout(request: Request):
    _csrf(request)
    auth.delete_session(request.cookies.get(auth.SESSION_COOKIE))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.SESSION_COOKIE, path="/")
    return resp


@router.get("/me")
def me(user=Depends(any_user)):
    return _me(user)


@router.post("/me/password")
async def change_password(request: Request, user=Depends(any_user)):
    data = await _json(request)

    def work():
        # After a temporary password the user just logged in with it, so it is not asked again.
        if not user["must_change_password"] and not auth.check_password(user, str(data.get("current") or "")):
            raise HTTPException(400, "Current password is wrong")
        if user["must_change_password"] and auth.check_password(user, str(data.get("new") or "")):
            raise HTTPException(400, "Choose a password different from the temporary one")
        try:
            auth.set_password(user["id"], str(data.get("new") or ""))
        except auth.AuthError as e:
            raise HTTPException(400, str(e))
        auth.delete_other_sessions(user["id"], request.cookies.get(auth.SESSION_COOKIE))
    await run_in_threadpool(work)
    return {"ok": True}


# ---------------------------------------------------------------- users and invites (admin)
def _user_row(r) -> dict:
    return {"id": r["id"], "username": r["username"], "name": r["name"] or r["username"],
            "isAdmin": bool(r["is_admin"]), "canUpload": bool(r["can_upload"]),
            "canDownload": bool(r["can_download"]), "canSuggest": bool(r["can_suggest"]),
            "locked": bool(r["locked"]), "mustChangePassword": bool(r["must_change_password"]),
            "created": r["created_at"], "lastSeen": r["last_seen"]}


def _invite_row(r) -> dict:
    return {"id": r["id"], "name": r["name"], "isAdmin": bool(r["is_admin"]), "canUpload": bool(r["can_upload"]),
            "canDownload": bool(r["can_download"]), "canSuggest": bool(r["can_suggest"]),
            "expiresDays": r["expires_days"], "expires": r["expires_at"], "created": r["created_at"],
            "expired": r["expires_at"] is not None and r["expires_at"] < now()}


def _target(user_id: int):
    target = auth.get_user_by_id(user_id)
    if not target:
        raise HTTPException(404, "User not found")
    return target


@router.get("/users")
def list_users(user=Depends(admin_user)):
    con = db.get()
    return {
        "users": [_user_row(r) for r in con.execute("SELECT * FROM users ORDER BY name COLLATE NOCASE")],
        "invites": [_invite_row(r) for r in con.execute("SELECT * FROM invites ORDER BY created_at DESC")],
    }


def _expiry(data) -> int:
    try:
        return int(data.get("expiresDays", 7))
    except (TypeError, ValueError):
        raise HTTPException(400, "Invalid expiry")


@router.post("/invites")
async def create_invite(request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            invite_id, key = auth.create_invite(
                str(data.get("name") or ""), created_by=user["username"], expires_days=_expiry(data),
                is_admin=parse_bool(data.get("isAdmin")), can_upload=parse_bool(data.get("canUpload")),
                can_download=parse_bool(data.get("canDownload"), True),
                can_suggest=parse_bool(data.get("canSuggest")))
        except auth.AuthError as e:
            raise HTTPException(400, str(e))
        row = db.get().execute("SELECT * FROM invites WHERE id=?", (invite_id,)).fetchone()
        return {**_invite_row(row), "key": key}
    return await run_in_threadpool(work)


@router.post("/invites/{invite_id}/key")
async def renew_invite_key(invite_id: int, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        con = db.get()
        if not con.execute("SELECT 1 FROM invites WHERE id=?", (invite_id,)).fetchone():
            raise HTTPException(404, "Invite not found")
        days = _expiry(data)
        if days not in (0, 1, 7, 30):
            raise HTTPException(400, "Expiry must be 1, 7 or 30 days, or never.")
        key = auth.new_invite_key(invite_id, days)
        return {**_invite_row(con.execute("SELECT * FROM invites WHERE id=?", (invite_id,)).fetchone()), "key": key}
    return await run_in_threadpool(work)


@router.delete("/invites/{invite_id}")
def delete_invite(invite_id: int, user=Depends(admin_user)):
    db.get().execute("DELETE FROM invites WHERE id=?", (invite_id,))
    return {"ok": True}


@router.patch("/users/{user_id}")
async def update_user(user_id: int, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        target = _target(user_id)
        own = target["id"] == user["id"]
        con = db.get()
        with db.transaction(con):
            if "name" in data:
                try:
                    con.execute("UPDATE users SET name=? WHERE id=?", (auth.validate_name(str(data["name"])), user_id))
                except auth.AuthError as e:
                    raise HTTPException(400, str(e))
            if "isAdmin" in data:
                make_admin = parse_bool(data["isAdmin"])
                if not make_admin and own:
                    raise HTTPException(400, "You cannot remove your own admin rights")
                con.execute("UPDATE users SET is_admin=? WHERE id=?", (int(make_admin), user_id))
            for key, col in (("canUpload", "can_upload"), ("canDownload", "can_download"),
                             ("canSuggest", "can_suggest")):
                if key in data:
                    con.execute(f"UPDATE users SET {col}=? WHERE id=?", (int(parse_bool(data[key])), user_id))
            if "locked" in data:
                lock = parse_bool(data["locked"])
                if lock and own:
                    raise HTTPException(400, "You cannot lock your own account")
                con.execute("UPDATE users SET locked=? WHERE id=?", (int(lock), user_id))
                if lock:
                    con.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
        return _user_row(auth.get_user_by_id(user_id))
    return await run_in_threadpool(work)


@router.post("/users/{user_id}/logout")
def logout_user(user_id: int, request: Request, user=Depends(admin_user)):
    _target(user_id)
    keep = request.cookies.get(auth.SESSION_COOKIE) if user_id == user["id"] else None
    auth.delete_other_sessions(user_id, keep)
    return {"ok": True}


@router.post("/users/{user_id}/temp-password")
def temp_password(user_id: int, user=Depends(admin_user)):
    if user_id == user["id"]:
        raise HTTPException(400, "Change your own password under Settings")
    _target(user_id)
    return {"password": auth.set_temporary_password(user_id)}


@router.delete("/users/{user_id}")
def delete_user(user_id: int, user=Depends(admin_user)):
    if user_id == user["id"]:
        raise HTTPException(400, "You cannot delete your own account")
    _target(user_id)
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
        "openSuggestions": con.execute("SELECT COUNT(*) FROM suggestions WHERE status='awaiting'").fetchone()[0]
        if user["is_admin"] else 0,
    }


@router.post("/library/scan")
async def library_scan(request: Request, user=Depends(admin_user)):
    data = await _json(request)
    scanner.request(full=parse_bool(data.get("full")))
    return {"ok": True}


# ---------------------------------------------------------------- editing library songs
@router.patch("/tracks/{track_id}")
async def edit_track(track_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            values = uploads.clean_tags(data.get("tags"))
        except uploads.UploadError as e:
            raise _upload_error(e)
        missing = [k for k in uploads.REQUIRED if not values[k]]
        if missing:
            raise HTTPException(400, f"Please fill in: {', '.join(missing)}")
        con = db.get()
        row = con.execute("SELECT path FROM tracks WHERE id=?", (track_id,)).fetchone()
        if not row or not (config.cfg.music_dir / row["path"]).is_file():
            raise HTTPException(404, "Song not found")
        values["genres"] = split_genres(values.pop("genre"))
        for key in ("track", "disc", "year"):
            values[key] = values[key] or 0
        con.execute("INSERT OR REPLACE INTO track_edits(path, data) VALUES (?,?)", (row["path"], json.dumps(values)))
        scanner.apply_edit(row["path"])
        return library.songs(con, user["id"], "t.id=?", (track_id,))[0]
    return await run_in_threadpool(work)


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


@router.post("/uploads/check")
async def upload_check(request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.check_song(str(data.get("title") or ""), str(data.get("artist") or ""))
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.post("/uploads/{upload_id}/lookup")
async def upload_lookup(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return {"matches": uploads.lookup(upload_id, str(data.get("artist") or ""), str(data.get("title") or ""))}
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.delete("/uploads/{upload_id}/cover")
def upload_remove_cover(upload_id: str, user=Depends(admin_user)):
    try:
        return uploads.remove_cover(upload_id)
    except uploads.UploadError as e:
        raise _upload_error(e)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.patch("/uploads/{upload_id}")
async def upload_update(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.update_tags(upload_id, data.get("tags"))
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.post("/uploads/{upload_id}/approve")
async def upload_approve(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.approve(upload_id, user["username"], data.get("tags"), data.get("requester"))
        except uploads.UploadError as e:
            raise _upload_error(e)
    return await run_in_threadpool(work)


@router.post("/uploads/{upload_id}/stage")
async def upload_stage(upload_id: str, request: Request, user=Depends(admin_user)):
    data = await _json(request)

    def work():
        try:
            return uploads.set_stage(upload_id, str(data.get("stage") or ""))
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


# ---------------------------------------------------------------- the Android app
# Reading is public: the download is offered before signing in, and the app holds no secrets.
@router.get("/app")
def app_release():
    have = apprelease.current()
    if not have:
        raise HTTPException(404, "No app has been uploaded")
    return {"versionCode": have[0], "versionName": have[1], "size": have[2].stat().st_size}


@router.get("/app/download")
def app_download():
    have = apprelease.current()
    if not have:
        raise HTTPException(404, "No app has been uploaded")
    return FileResponse(have[2], media_type="application/vnd.android.package-archive", filename=f"zvuk-{have[1]}.apk")


@router.put("/app")
async def app_upload(request: Request, versionCode: int, versionName: str):
    """Only the upload key opens this; it opens nothing else. No cookie counts here, so no CSRF."""
    expected = config.cfg.app_key
    if len(expected) < 32:
        raise HTTPException(404, "Uploading the app is turned off")
    ip = client_ip(request)
    if auth.ip_limiter.blocked(ip):
        raise HTTPException(429, "Too many failed attempts. Try again in 15 minutes.")
    if not hmac.compare_digest(request.headers.get("x-zvuk-app-key", "").encode(), expected.encode()):
        auth.ip_limiter.fail(ip)
        raise HTTPException(403, "Wrong upload key")
    tmp = apprelease.folder() / f"upload-{uuid.uuid4().hex}.tmp"
    try:
        apprelease.check_version(versionCode, versionName)
        apprelease.folder().mkdir(parents=True, exist_ok=True)
        written = 0
        with open(tmp, "wb") as fh:
            async for chunk in request.stream():
                written += len(chunk)
                if written > apprelease.MAX_BYTES:
                    raise apprelease.ReleaseError("The file is larger than 100 MB", 413)
                fh.write(chunk)
        await run_in_threadpool(apprelease.publish, tmp, versionCode, versionName)
    except apprelease.ReleaseError as e:
        raise HTTPException(e.status, str(e))
    finally:
        tmp.unlink(missing_ok=True)
    return app_release()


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


# ---------------------------------------------------------------- suggestions
SUGGESTION_STATUSES = ("awaiting", "checking", "working", "accepted", "rejected")


def _suggestion_row(r) -> dict:
    return {"id": r["id"], "user": r["username"], "artist": r["artist"], "title": r["title"], "url": r["url"],
            "comment": r["comment"], "status": r["status"], "created": r["created_at"],
            "reviewedAt": r["reviewed_at"], "reviewedBy": r["reviewed_by"]}


def _clean_url(url: str) -> str:
    url = (url or "").strip()
    if not url:
        return ""
    if "://" not in url:
        if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:(?!\d)", url):  # other schemes like javascript: or mailto:
            raise HTTPException(400, "The link must be a web address (http or https)")
        url = "https://" + url
    parts = urlparse(url)
    if parts.scheme not in ("http", "https") or not parts.netloc or len(url) > 500:
        raise HTTPException(400, "The link must be a web address (http or https)")
    return url


@router.get("/suggestions")
def list_suggestions(user=Depends(suggester)):
    con = db.get()
    if user["is_admin"]:
        rows = con.execute("SELECT * FROM suggestions ORDER BY status IN ('accepted','rejected'), created_at DESC "
                           "LIMIT 1000")
    else:
        rows = con.execute("SELECT * FROM suggestions WHERE user_id=? ORDER BY created_at DESC LIMIT 1000",
                           (user["id"],))
    return [_suggestion_row(r) for r in rows]


@router.post("/suggestions")
async def add_suggestion(request: Request, user=Depends(suggester)):
    data = await _json(request)
    title = " ".join(str(data.get("title") or "").split())
    if not title:
        raise HTTPException(400, "The title is required")
    values = (user["id"], user["username"], " ".join(str(data.get("artist") or "").split())[:200], title[:200],
              _clean_url(str(data.get("url") or "")), str(data.get("comment") or "").strip()[:1000], now())

    def work():
        con = db.get()
        sid = con.execute("INSERT INTO suggestions(user_id, username, artist, title, url, comment, created_at) "
                          "VALUES (?,?,?,?,?,?,?)", values).lastrowid
        return _suggestion_row(con.execute("SELECT * FROM suggestions WHERE id=?", (sid,)).fetchone())
    return await run_in_threadpool(work)


@router.patch("/suggestions/{suggestion_id}")
async def review_suggestion(suggestion_id: int, request: Request, user=Depends(admin_user)):
    data = await _json(request)
    status = data.get("status")
    if status not in SUGGESTION_STATUSES:
        raise HTTPException(400, "Status must be one of: " + ", ".join(SUGGESTION_STATUSES))

    def work():
        con = db.get()
        cur = con.execute("UPDATE suggestions SET status=?, reviewed_at=?, reviewed_by=? WHERE id=?",
                          (status, now(), user["username"], suggestion_id))
        if not cur.rowcount:
            raise HTTPException(404, "Suggestion not found")
        return _suggestion_row(con.execute("SELECT * FROM suggestions WHERE id=?", (suggestion_id,)).fetchone())
    return await run_in_threadpool(work)


@router.delete("/suggestions/{suggestion_id}")
def delete_suggestion(suggestion_id: int, user=Depends(suggester)):
    con = db.get()
    row = con.execute("SELECT user_id FROM suggestions WHERE id=?", (suggestion_id,)).fetchone()
    if not row or (row["user_id"] != user["id"] and not user["is_admin"]):
        raise HTTPException(404, "Suggestion not found")
    con.execute("DELETE FROM suggestions WHERE id=?", (suggestion_id,))
    return {"ok": True}


# ---------------------------------------------------------------- home dashboard
@router.get("/dashboard")
def dashboard(user=Depends(current_user)):
    con, uid = db.get(), user["id"]
    totals = con.execute(
        "SELECT COUNT(*) AS plays, COALESCE(SUM(t.duration), 0) AS secs FROM plays p "
        "JOIN tracks t ON t.id = p.track_id WHERE p.user_id=?", (uid,)).fetchone()
    favorites = con.execute(  # as the Favorites page: songs, albums and artists still in the library
        "SELECT COUNT(*) FROM annotations WHERE user_id=? AND starred_at IS NOT NULL AND item_id IN "
        "(SELECT id FROM tracks UNION ALL SELECT id FROM albums UNION ALL SELECT id FROM artists)",
        (uid,)).fetchone()[0]
    top = con.execute(
        "SELECT t.artist_id AS id, t.artist AS name, COUNT(*) AS n FROM plays p JOIN tracks t ON t.id = p.track_id "
        "WHERE p.user_id=? AND p.played_at >= ? GROUP BY t.artist_id ORDER BY n DESC LIMIT 1",
        (uid, now() - 30 * 86400)).fetchone()
    requests = [
        {"kind": "upload", "id": u["id"], "title": u["tags"].get("title") or u["originalName"],
         "artist": u["tags"].get("artist", ""), "state": u["state"], "note": u["note"],
         "albumId": u.get("albumId"), "created": u["created"]}
        for u in uploads.listing(None, uid, 20)
    ] + [
        {"kind": "suggestion", "id": s["id"], "title": s["title"], "artist": s["artist"], "state": s["status"],
         "created": s["created_at"]}
        for s in con.execute("SELECT * FROM suggestions WHERE user_id=? ORDER BY created_at DESC LIMIT 20", (uid,))
    ]
    requests.sort(key=lambda x: x["created"], reverse=True)
    result = {
        "requests": requests[:20],
        "name": user["name"] or user["username"],
        "plays": totals["plays"], "seconds": round(totals["secs"]), "favorites": favorites,
        "topArtist": {"id": top["id"], "name": top["name"], "plays": top["n"]} if top else None,
    }
    if user["is_admin"]:
        result["admin"] = {
            "pendingUploads": con.execute("SELECT COUNT(*) FROM uploads WHERE status='pending'").fetchone()[0],
            "openSuggestions": con.execute("SELECT COUNT(*) FROM suggestions WHERE status='awaiting'").fetchone()[0],
            "pendingInvites": con.execute("SELECT COUNT(*) FROM invites WHERE expires_at IS NULL OR expires_at >= ?",
                                          (now(),)).fetchone()[0],
            "scanning": scanner.scanning, "lastScan": scanner.last_scan, "lastError": scanner.last_error,
            "tracks": con.execute("SELECT COUNT(*) FROM tracks").fetchone()[0],
        }
    return result


# ---------------------------------------------------------------- sorted lists (Songs, Albums, Artists)
# Sort keys are whitelisted here: request text never reaches the SQL. Missing values go last in both directions.
def _order(expr: str, direction: str, tail: str) -> str:
    if expr == "random()":
        return expr
    return f"{expr} IS NULL, {expr} {direction}, {tail}"


def _direction(value: str, default: str) -> str:
    value = value or default
    if value not in ("asc", "desc"):
        raise HTTPException(400, "Unknown direction")
    return value


SONG_SORTS = {  # key -> expression
    "title": "NULLIF(t.sort_title, '')",
    "artist": "(SELECT sort_name FROM artists WHERE id = t.artist_id)",
    "album": "(SELECT sort_name FROM albums WHERE id = t.album_id)",
    "year": "NULLIF(t.year, 0)",
    "duration": "NULLIF(t.duration, 0)",
    "track": "NULLIF(t.track, 0)",
    "added": "t.created_at",
    "plays": "COALESCE(a.play_count, 0)",
    "played": "a.last_played",
    "rating": "NULLIF(a.rating, 0)",
    "favorite": "a.starred_at",
    "genre": "NULLIF(t.genres, '') COLLATE NOCASE",
    "source": "s.added_by COLLATE NOCASE",
    "bitrate": "NULLIF(t.bitrate, 0)",
    "size": "t.size",
    "random": "shuffle_key(t.id, {seed})",
}


@router.get("/songs")
def song_list(sort: str = "title", dir: str = "", q: str = "", genre: str = "", artist: str = "",
              offset: int = 0, limit: int = 100, seed: int = 0, user=Depends(current_user)):
    if sort not in SONG_SORTS:
        raise HTTPException(400, "Unknown sort")
    # inside one album, songs stay in disc and track order
    tail = ("t.album_id, t.disc, t.track, t.id" if sort in ("artist", "album") else "t.sort_title, t.artist, t.id")
    if sort == "artist":  # album ids are hashes, so order an artist's albums by name first
        tail = f"{SONG_SORTS['album']}, {tail}"
    expr = SONG_SORTS[sort].format(seed=int(seed) % 2**31) if sort == "random" else SONG_SORTS[sort]
    order = _order(expr, _direction(dir, "asc"), tail)
    where, params = library.like_terms("t.search", q)
    if genre:
        where += " AND t.id IN (SELECT track_id FROM track_genres WHERE genre = ? COLLATE NOCASE)"
        params.append(genre)
    if artist:  # everything by one artist, compilation appearances included, in one response
        where += " AND (t.artist_id = ? OR t.album_artist_id = ?)"
        params += [artist, artist]
        limit, offset = -1, 0
    else:
        limit = max(1, min(limit, 500))
    return library.songs(db.get(), user["id"], where, params, order, limit, max(0, offset))


# sort -> (where, expression, default direction, tie break). Some sorts only list what makes sense for them.
ALBUM_SORTS = {
    "name": ("1", "al.sort_name", "asc", "al.id"),
    "artist": ("1", "al.artist_sort", "asc", "al.year, al.sort_name, al.id"),
    "year": ("1", "NULLIF(al.year, 0)", "desc", "al.sort_name, al.id"),
    "newest": ("1", "al.created_at", "desc", "al.sort_name, al.id"),
    "recent": ("a.last_played IS NOT NULL", "a.last_played", "desc", "al.id"),
    "frequent": ("a.play_count > 0", "NULLIF(a.play_count, 0)", "desc", "al.sort_name, al.id"),
    "starred": ("a.starred_at IS NOT NULL", "a.starred_at", "desc", "al.id"),
    "highest": ("a.rating > 0", "NULLIF(a.rating, 0)", "desc", "al.sort_name, al.id"),
    "songs": ("1", "al.song_count", "desc", "al.sort_name, al.id"),
    "duration": ("1", "al.duration", "desc", "al.sort_name, al.id"),
    "genre": ("1", "NULLIF(al.genre, '') COLLATE NOCASE", "asc", "al.sort_name, al.id"),
    "random": ("1", "random()", "asc", ""),
}
_HAS_ALBUMS = "ar.album_count > 0"
ARTIST_SORTS = {
    "name": (_HAS_ALBUMS, "ar.sort_name", "asc", "ar.id"),
    "albums": (_HAS_ALBUMS, "ar.album_count", "desc", "ar.sort_name, ar.id"),
    "songs": (_HAS_ALBUMS, "ar.song_count", "desc", "ar.sort_name, ar.id"),
    "newest": (_HAS_ALBUMS, "(SELECT MAX(created_at) FROM albums WHERE artist_id = ar.id)", "desc",
               "ar.sort_name, ar.id"),
    "recent": (f"{_HAS_ALBUMS} AND a.last_played IS NOT NULL", "a.last_played", "desc", "ar.id"),
    "frequent": (f"{_HAS_ALBUMS} AND a.play_count > 0", "a.play_count", "desc", "ar.sort_name, ar.id"),
    "starred": (f"{_HAS_ALBUMS} AND a.starred_at IS NOT NULL", "a.starred_at", "desc", "ar.id"),
    "random": (_HAS_ALBUMS, "random()", "asc", ""),
}


def _strip_keys(items: list[dict], key) -> list[list]:
    """The side strip: each key (a letter or a year) with the index of its first item."""
    keys, last = [], None
    for i, item in enumerate(items):
        k = key(item)
        if k != last:
            keys.append([k, i])
            last = k
    return keys


# shortcut: the whole sorted list goes out in one response (small objects); fine up to ~20k items, page it beyond that
@router.get("/browse/{kind}")
def browse(kind: str, sort: str = "name", dir: str = "", genre: str = "", year: int = 0,
           user=Depends(current_user)):
    con, uid = db.get(), user["id"]
    if kind == "albums":
        if sort not in ALBUM_SORTS:
            raise HTTPException(400, "Unknown sort")
        where, expr, default, tail = ALBUM_SORTS[sort]
        order, params = _order(expr, _direction(dir, default), tail), []
        if genre or year:  # a genre or year page lists all its albums in every order, never-played ones last
            where = "1"
        if genre:
            where += (" AND al.id IN (SELECT t.album_id FROM tracks t JOIN track_genres g ON g.track_id = t.id "
                      "WHERE g.genre = ? COLLATE NOCASE)")
            params.append(genre)
        if year:
            where += " AND al.year = ?"
            params.append(year)
        items = [{"id": a["id"], "name": a["name"], "artist": a["artist"], "artistId": a["artistId"],
                  "year": a["year"], "coverArt": a["coverArt"]}
                 for a in library.albums(con, uid, where, params, order)]
        key = {"name": lambda a: index_letter(a["name"]), "artist": lambda a: index_letter(a["artist"]),
               "year": lambda a: str(a["year"] or "–")}.get(sort)
    elif kind == "artists":
        if sort not in ARTIST_SORTS:
            raise HTTPException(400, "Unknown sort")
        where, expr, default, tail = ARTIST_SORTS[sort]
        order = _order(expr, _direction(dir, default), tail)
        items = [{"id": a["id"], "name": a["name"], "coverArt": a["coverArt"], "albumCount": a["albumCount"]}
                 for a in library.artists(con, uid, where, (), order)]
        key = ((lambda a: index_letter(a["name"])) if sort == "name" else None)
    else:
        raise HTTPException(404, "Unknown list")
    return {"items": items, "keys": _strip_keys(items, key) if key else []}
