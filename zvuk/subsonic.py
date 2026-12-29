"""The Subsonic / OpenSubsonic REST API under /rest, used by phone and desktop apps and by the web player."""
from __future__ import annotations

import json
import logging
import re
import time
from typing import Callable
from urllib.parse import parse_qs

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response

from . import auth, config, db, library, media
from .config import API_VERSION, VERSION
from .scanner import scanner
from .util import IGNORED_ARTICLES, index_letter, iso, make_id, norm, now, parse_bool, sort_name

log = logging.getLogger("zvuk.subsonic")
router = APIRouter()

# Methods a browser may call with only the session cookie (it cannot add headers to <audio>/<img>).
COOKIE_OK_WITHOUT_HEADER = {"stream", "download", "getCoverArt"}
NO_AUTH = {"getOpenSubsonicExtensions"}
MAX_FORM_BODY = 2 * 1024 * 1024


class SubsonicError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def not_found(what: str = "Item") -> SubsonicError:
    return SubsonicError(70, f"{what} not found")


class Ctx:
    def __init__(self, params: dict[str, list[str]], request: Request, method: str):
        self.params = params
        self.request = request
        self.method = method
        self.user = None
        self.con = None

    @property
    def uid(self) -> int:
        return self.user["id"]

    def get(self, name: str, default: str | None = None) -> str | None:
        v = self.params.get(name)
        return v[0] if v else default

    def req(self, name: str) -> str:
        v = self.get(name)
        if v is None or v == "":
            raise SubsonicError(10, f"Required parameter is missing: {name}")
        return v

    def all(self, name: str) -> list[str]:
        return [v for v in self.params.get(name, []) if v != ""]

    def int(self, name: str, default: int, lo: int | None = None, hi: int | None = None) -> int:
        raw = self.get(name)
        try:
            v = int(raw) if raw not in (None, "") else default
        except ValueError:
            raise SubsonicError(0, f"Parameter {name} must be a number")
        v = max(-2**62, min(v, 2**62))  # anything bigger does not fit in the database
        if lo is not None:
            v = max(lo, v)
        if hi is not None:
            v = min(hi, v)
        return v

    def bool(self, name: str, default: bool = False) -> bool:
        return parse_bool(self.get(name), default)

    def require_admin(self) -> None:
        if not self.user["is_admin"]:
            raise SubsonicError(50, "Only an admin can do that")


METHODS: dict[str, Callable[[Ctx], object]] = {}


def endpoint(*names: str):
    def deco(fn):
        for n in names:
            METHODS[n] = fn
        return fn
    return deco


# ---------------------------------------------------------------- response rendering
_INVALID_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


def _scalar(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    return _INVALID_XML.sub("", str(v))


def _esc(s: str, attr: bool) -> str:
    s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    if attr:
        s = s.replace('"', "&quot;").replace("\n", "&#10;").replace("\r", "&#13;").replace("\t", "&#9;")
    return s


def _xml(name: str, value, out: list[str], extra: str = "") -> None:
    if not isinstance(value, dict):
        out.append(f"<{name}>{_esc(_scalar(value), False)}</{name}>")
        return
    attrs, children, text = [], [], None
    for k, v in value.items():
        if v is None:
            continue
        if k == "value" and not isinstance(v, (dict, list)):
            text = v
        elif isinstance(v, dict):
            children.append((k, v))
        elif isinstance(v, list):
            children.extend((k, item) for item in v)
        else:
            attrs.append(f' {k}="{_esc(_scalar(v), True)}"')
    out.append(f"<{name}{extra}{''.join(attrs)}")
    if not children and text is None:
        out.append("/>")
        return
    out.append(">")
    if text is not None:
        out.append(_esc(_scalar(text), False))
    for k, v in children:
        _xml(k, v, out)
    out.append(f"</{name}>")


def _clean(v):
    if isinstance(v, dict):
        return {k: _clean(x) for k, x in v.items() if x is not None}
    if isinstance(v, list):
        return [_clean(x) for x in v]
    return v


def render(params: dict, payload: dict | None = None, error: SubsonicError | None = None) -> Response:
    body = {"status": "failed" if error else "ok", "version": API_VERSION, "type": "zvuk",
            "serverVersion": VERSION, "openSubsonic": True}
    if error:
        body["error"] = {"code": error.code, "message": error.message}
    if payload:
        body.update(payload)
    fmt = (params.get("f") or ["xml"])[0]
    if fmt in ("json", "jsonp"):
        text = json.dumps({"subsonic-response": _clean(body)}, ensure_ascii=False, separators=(",", ":"))
        callback = (params.get("callback") or [""])[0]
        if fmt == "jsonp" and re.fullmatch(r"[A-Za-z_$][\w$.]{0,63}", callback):
            return Response(f"{callback}({text});", media_type="application/javascript")
        return Response(text, media_type="application/json")
    out = ['<?xml version="1.0" encoding="UTF-8"?>']
    _xml("subsonic-response", body, out, ' xmlns="http://subsonic.org/restapi"')
    return Response("".join(out), media_type="text/xml; charset=utf-8")


# ---------------------------------------------------------------- request handling
def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _authenticate(ctx: Ctx) -> None:
    username = ctx.get("u")
    request = ctx.request
    if not username:
        token = request.cookies.get(auth.SESSION_COOKIE)
        if token and (request.headers.get("x-zvuk-client") or ctx.method in COOKIE_OK_WITHOUT_HEADER):
            user = auth.session_user(token)
            if user:
                if user["must_change_password"]:
                    raise SubsonicError(50, "Set a new password first")
                ctx.user = user
                return
        if ctx.get("apiKey"):
            raise SubsonicError(42, "API keys are not supported, use username and password")
        raise SubsonicError(10, "Required parameter is missing: u")
    ip = client_ip(request)
    if auth.login_blocked(ip, username):
        raise SubsonicError(40, "Too many failed logins, try again in 15 minutes")
    user = auth.get_user(username)
    password, token, salt = ctx.get("p"), ctx.get("t"), ctx.get("s")
    ok = False
    if password is None and not (token and salt):
        raise SubsonicError(10, "Required parameter is missing: p or t and s")
    if user is not None:
        if password is not None:
            if password.startswith("enc:"):
                try:
                    password = bytes.fromhex(password[4:]).decode("utf-8")
                except ValueError:
                    password = None
            ok = password is not None and auth.check_password(user, password)
        else:
            ok = auth.check_token(user, token, salt)
    if not ok:
        auth.login_failed(ip, username)
        raise SubsonicError(40, "Wrong username or password")
    auth.login_ok(ip, username)
    if user["locked"]:
        raise SubsonicError(40, "This account is locked")
    if user["must_change_password"]:
        raise SubsonicError(40, "Log in on the Zvuk website and set a new password first")
    ctx.user = user


def _dispatch(ctx: Ctx, fn) -> Response:
    try:
        ctx.con = db.get()
        if ctx.method not in NO_AUTH:
            _authenticate(ctx)
            auth.touch_user(ctx.uid)
        result = fn(ctx)
        if isinstance(result, Response):
            return result
        return render(ctx.params, result)
    except SubsonicError as e:
        return render(ctx.params, error=e)
    except Exception:
        log.exception("Error in %s", ctx.method)
        return render(ctx.params, error=SubsonicError(0, "Internal server error"))


@router.api_route("/rest/{method}", methods=["GET", "POST"])
async def handle(method: str, request: Request) -> Response:
    name = method[:-5] if method.endswith(".view") else method
    params: dict[str, list[str]] = {}
    for k, v in request.query_params.multi_items():
        params.setdefault(k, []).append(v)
    if request.method == "POST":
        ctype = request.headers.get("content-type", "")
        if ctype.startswith("application/x-www-form-urlencoded"):
            body = b""
            async for chunk in request.stream():
                body += chunk
                if len(body) > MAX_FORM_BODY:
                    return render(params, error=SubsonicError(0, "Request too large"))
            for k, vs in parse_qs(body.decode("utf-8", "replace"), keep_blank_values=True).items():
                params.setdefault(k, []).extend(vs)
    fn = METHODS.get(name)
    if fn is None:
        return render(params, error=SubsonicError(0, f"Not implemented: {name}"))
    ctx = Ctx(params, request, name)
    return await run_in_threadpool(_dispatch, ctx, fn)


# ---------------------------------------------------------------- system
@endpoint("ping")
def ping(ctx):
    return None


@endpoint("getLicense")
def get_license(ctx):
    return {"license": {"valid": True}}


@endpoint("getOpenSubsonicExtensions")
def get_extensions(ctx):
    return {"openSubsonicExtensions": [
        {"name": "formPost", "versions": [1]},
        {"name": "songLyrics", "versions": [1]},
        {"name": "transcodeOffset", "versions": [1]},
    ]}


@endpoint("getMusicFolders")
def get_music_folders(ctx):
    return {"musicFolders": {"musicFolder": [{"id": 1, "name": "Music"}]}}


@endpoint("getScanStatus")
def get_scan_status(ctx):
    return {"scanStatus": {"scanning": scanner.scanning, "count": scanner.count}}


@endpoint("startScan")
def start_scan(ctx):
    ctx.require_admin()
    scanner.request(full=ctx.bool("fullScan"))
    return {"scanStatus": {"scanning": True, "count": scanner.count}}


def _last_modified(ctx) -> int:
    return int(db.meta_get("last_scan", "0") or 0) * 1000


# ---------------------------------------------------------------- browsing (folders)
def _grouped(items: list[dict], name_key: str = "name") -> list[dict]:
    groups: dict[str, list] = {}
    for it in items:
        groups.setdefault(index_letter(it[name_key]), []).append(it)
    keys = sorted(groups, key=lambda k: (k == "#", k))
    return [{"name": k, "artist": groups[k]} for k in keys]


def _starred_map(ctx, ids: list[str]) -> dict[str, dict]:
    if not ids:
        return {}
    out = {}
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        for r in ctx.con.execute(
                f"SELECT item_id, starred_at, rating, play_count FROM annotations WHERE user_id=? "
                f"AND item_id IN ({','.join('?' * len(chunk))})", (ctx.uid, *chunk)):
            out[r["item_id"]] = r
    return out


def _dir_children(ctx, dir_id: str) -> list[dict]:
    rows = ctx.con.execute("SELECT id, name, parent_id FROM dirs WHERE parent_id=? ORDER BY name COLLATE NOCASE",
                           (dir_id,)).fetchall()
    ann = _starred_map(ctx, [r["id"] for r in rows])
    return [{"id": r["id"], "parent": r["parent_id"], "isDir": True, "title": r["name"], "name": r["name"],
             "coverArt": r["id"], "starred": iso(ann[r["id"]]["starred_at"]) if r["id"] in ann else None}
            for r in rows]


@endpoint("getIndexes")
def get_indexes(ctx):
    last = _last_modified(ctx)
    result = {"lastModified": last, "ignoredArticles": IGNORED_ARTICLES}
    if ctx.int("ifModifiedSince", 0) >= last > 0:
        return {"indexes": result}
    root = make_id("dir", "")
    result["index"] = _grouped(_dir_children(ctx, root))
    result["child"] = library.songs(ctx.con, ctx.uid, "t.dir_id=?", (root,), "t.path")
    return {"indexes": result}


@endpoint("getMusicDirectory")
def get_music_directory(ctx):
    item_id = ctx.req("id")
    con = ctx.con
    if item_id.startswith("dir-"):
        d = con.execute("SELECT * FROM dirs WHERE id=?", (item_id,)).fetchone()
        if not d:
            raise not_found("Folder")
        ann = _starred_map(ctx, [item_id]).get(item_id)
        children = _dir_children(ctx, item_id) + library.songs(con, ctx.uid, "t.dir_id=?", (item_id,), "t.path")
        return {"directory": {"id": d["id"], "parent": d["parent_id"], "name": d["name"],
                              "starred": iso(ann["starred_at"]) if ann else None, "child": children}}
    if item_id.startswith("ar-"):
        a = con.execute("SELECT * FROM artists WHERE id=?", (item_id,)).fetchone()
        if not a:
            raise not_found("Artist")
        children = library.albums(con, ctx.uid, "al.artist_id=?", (item_id,), "al.year, al.sort_name", child=True)
        return {"directory": {"id": a["id"], "name": a["name"], "child": children}}
    if item_id.startswith("al-"):
        a = con.execute("SELECT * FROM albums WHERE id=?", (item_id,)).fetchone()
        if not a:
            raise not_found("Album")
        children = library.songs(con, ctx.uid, "t.album_id=?", (item_id,))
        return {"directory": {"id": a["id"], "parent": a["artist_id"], "name": a["name"], "child": children}}
    raise not_found("Folder")


@endpoint("getGenres")
def get_genres(ctx):
    rows = ctx.con.execute(
        "SELECT MIN(g.genre) AS name, COUNT(*) AS songs, COUNT(DISTINCT t.album_id) AS albums "
        "FROM track_genres g JOIN tracks t ON t.id = g.track_id GROUP BY g.genre COLLATE NOCASE "
        "ORDER BY g.genre COLLATE NOCASE").fetchall()
    return {"genres": {"genre": [{"value": r["name"], "songCount": r["songs"], "albumCount": r["albums"]}
                                 for r in rows]}}


# ---------------------------------------------------------------- browsing (tags)
@endpoint("getArtists")
def get_artists(ctx):
    items = library.artists(ctx.con, ctx.uid, "ar.album_count > 0")
    return {"artists": {"ignoredArticles": IGNORED_ARTICLES, "lastModified": _last_modified(ctx),
                        "index": _grouped(items)}}


@endpoint("getArtist")
def get_artist(ctx):
    artist_id = ctx.req("id")
    rows = library.artists(ctx.con, ctx.uid, "ar.id=?", (artist_id,))
    if not rows:
        raise not_found("Artist")
    result = rows[0]
    result["album"] = library.albums(ctx.con, ctx.uid, "al.artist_id=?", (artist_id,), "al.year, al.sort_name")
    return {"artist": result}


@endpoint("getAlbum")
def get_album(ctx):
    album_id = ctx.req("id")
    rows = library.albums(ctx.con, ctx.uid, "al.id=?", (album_id,))
    if not rows:
        raise not_found("Album")
    result = rows[0]
    result["song"] = library.songs(ctx.con, ctx.uid, "t.album_id=?", (album_id,))
    return {"album": result}


@endpoint("getSong")
def get_song(ctx):
    rows = library.songs(ctx.con, ctx.uid, "t.id=?", (ctx.req("id"),))
    if not rows:
        raise not_found("Song")
    return {"song": rows[0]}


@endpoint("getArtistInfo", "getArtistInfo2")
def get_artist_info(ctx):
    artist_id = ctx.req("id")
    count = ctx.int("count", 20, 0, 100)
    con = ctx.con
    genres = [r[0] for r in con.execute(
        "SELECT DISTINCT g.genre FROM track_genres g JOIN tracks t ON t.id=g.track_id "
        "WHERE t.album_artist_id=? OR t.artist_id=? LIMIT 5", (artist_id, artist_id))]
    similar = []
    if genres and count:
        marks = ",".join("?" * len(genres))
        similar = library.artists(
            con, ctx.uid,
            f"ar.album_count > 0 AND ar.id <> ? AND ar.id IN (SELECT t.album_artist_id FROM tracks t "
            f"JOIN track_genres g ON g.track_id = t.id WHERE g.genre IN ({marks}))",
            (artist_id, *genres), "random()", count)
    key = "artistInfo2" if ctx.method == "getArtistInfo2" else "artistInfo"
    return {key: {"biography": "", "similarArtist": similar}}


@endpoint("getAlbumInfo", "getAlbumInfo2")
def get_album_info(ctx):
    return {"albumInfo": {"notes": ""}}


@endpoint("getSimilarSongs", "getSimilarSongs2")
def get_similar_songs(ctx):
    item_id = ctx.req("id")
    count = ctx.int("count", 50, 1, 500)
    con = ctx.con
    col = {"ar-": "t.album_artist_id = ? OR t.artist_id", "al-": "t.album_id", "tr-": "t.id"}.get(item_id[:3])
    if col is None:
        raise not_found()
    args = (item_id, item_id) if item_id.startswith("ar-") else (item_id,)
    genres = [r[0] for r in con.execute(
        f"SELECT DISTINCT g.genre FROM track_genres g JOIN tracks t ON t.id=g.track_id WHERE {col}=? LIMIT 10", args)]
    if genres:
        marks = ",".join("?" * len(genres))
        result = library.songs(con, ctx.uid, f"t.id IN (SELECT track_id FROM track_genres WHERE genre IN ({marks}))",
                               genres, "random()", count)
    else:
        result = library.songs(con, ctx.uid, "1", (), "random()", count)
    key = "similarSongs2" if ctx.method == "getSimilarSongs2" else "similarSongs"
    return {key: {"song": result}}


@endpoint("getTopSongs")
def get_top_songs(ctx):
    name = ctx.req("artist")
    count = ctx.int("count", 50, 1, 500)
    artist_id = make_id("ar", norm(name))
    result = library.songs(
        ctx.con, ctx.uid, "(t.artist_id=? OR t.album_artist_id=?)", (artist_id, artist_id),
        "(SELECT COALESCE(SUM(x.play_count), 0) FROM annotations x WHERE x.item_id = t.id) DESC, t.sort_title",
        count)
    return {"topSongs": {"song": result}}


# ---------------------------------------------------------------- lists
def _album_list(ctx, child: bool):
    list_type = ctx.req("type")
    size = ctx.int("size", 10, 1, 500)
    offset = ctx.int("offset", 0, 0)
    where, params, order = "1", [], "al.sort_name"
    if list_type == "random":
        order = "random()"
    elif list_type == "newest":
        order = "al.created_at DESC, al.sort_name"
    elif list_type == "highest":
        where, order = "a.rating > 0", "a.rating DESC, al.sort_name"
    elif list_type == "frequent":
        where, order = "a.play_count > 0", "a.play_count DESC, al.sort_name"
    elif list_type == "recent":
        where, order = "a.last_played IS NOT NULL", "a.last_played DESC"
    elif list_type == "alphabeticalByName":
        order = "al.sort_name"
    elif list_type == "alphabeticalByArtist":
        order = "al.artist_sort, al.year, al.sort_name"
    elif list_type == "starred":
        where, order = "a.starred_at IS NOT NULL", "a.starred_at DESC"
    elif list_type == "byYear":
        y1, y2 = ctx.int("fromYear", 0), ctx.int("toYear", 9999)
        lo, hi = min(y1, y2), max(y1, y2)
        where, params = "al.year BETWEEN ? AND ?", [lo, hi]
        order = "al.year DESC, al.sort_name" if y1 > y2 else "al.year, al.sort_name"
    elif list_type == "byGenre":
        genre = ctx.req("genre")
        where = ("al.id IN (SELECT t.album_id FROM tracks t JOIN track_genres g ON g.track_id = t.id "
                 "WHERE g.genre = ? COLLATE NOCASE)")
        params = [genre]
    else:
        raise SubsonicError(0, f"Unknown list type: {list_type}")
    return library.albums(ctx.con, ctx.uid, where, params, order, size, offset, child=child)


@endpoint("getAlbumList")
def get_album_list(ctx):
    return {"albumList": {"album": _album_list(ctx, child=True)}}


@endpoint("getAlbumList2")
def get_album_list2(ctx):
    return {"albumList2": {"album": _album_list(ctx, child=False)}}


@endpoint("getRandomSongs")
def get_random_songs(ctx):
    size = ctx.int("size", 10, 1, 500)
    where, params = ["1"], []
    if ctx.get("genre"):
        where.append("t.id IN (SELECT track_id FROM track_genres WHERE genre = ? COLLATE NOCASE)")
        params.append(ctx.get("genre"))
    if ctx.get("fromYear"):
        where.append("t.year >= ?")
        params.append(ctx.int("fromYear", 0))
    if ctx.get("toYear"):
        where.append("t.year <= ?")
        params.append(ctx.int("toYear", 9999))
    return {"randomSongs": {"song": library.songs(ctx.con, ctx.uid, " AND ".join(where), params, "random()", size)}}


@endpoint("getSongsByGenre")
def get_songs_by_genre(ctx):
    genre = ctx.req("genre")
    count = ctx.int("count", 10, 1, 500)
    offset = ctx.int("offset", 0, 0)
    result = library.songs(ctx.con, ctx.uid,
                           "t.id IN (SELECT track_id FROM track_genres WHERE genre = ? COLLATE NOCASE)",
                           (genre,), "t.artist, t.album_id, t.disc, t.track", count, offset)
    return {"songsByGenre": {"song": result}}


NOW_PLAYING: dict[int, dict] = {}


@endpoint("getNowPlaying")
def get_now_playing(ctx):
    entries = []
    cutoff = time.time() - 20 * 60
    for uid, np in list(NOW_PLAYING.items()):
        if np["time"] < cutoff:
            NOW_PLAYING.pop(uid, None)
            continue
        found = library.songs(ctx.con, ctx.uid, "t.id=?", (np["id"],))
        if found:
            e = found[0]
            e.update({"username": np["username"], "minutesAgo": int((time.time() - np["time"]) // 60),
                      "playerId": 1, "playerName": np["player"]})
            entries.append(e)
    return {"nowPlaying": {"entry": entries}}


def _starred(ctx, child: bool):
    con, uid = ctx.con, ctx.uid
    return {
        "artist": library.artists(con, uid, "a.starred_at IS NOT NULL", (), "a.starred_at DESC"),
        "album": library.albums(con, uid, "a.starred_at IS NOT NULL", (), "a.starred_at DESC", child=child),
        "song": library.songs(con, uid, "a.starred_at IS NOT NULL", (), "a.starred_at DESC"),
    }


@endpoint("getStarred")
def get_starred(ctx):
    return {"starred": _starred(ctx, True)}


@endpoint("getStarred2")
def get_starred2(ctx):
    return {"starred2": _starred(ctx, False)}


# ---------------------------------------------------------------- search
def _search(ctx, child: bool) -> dict:
    query = (ctx.get("query") or "").strip()
    if query in ('""', "''", "*"):
        query = ""
    con, uid = ctx.con, ctx.uid
    a_count, a_off = ctx.int("artistCount", 20, 0, 500), ctx.int("artistOffset", 0, 0)
    al_count, al_off = ctx.int("albumCount", 20, 0, 500), ctx.int("albumOffset", 0, 0)
    s_count, s_off = ctx.int("songCount", 20, 0, 500), ctx.int("songOffset", 0, 0)
    result = {}
    if a_count:
        w, p = library.like_terms("ar.search", query)
        result["artist"] = library.artists(con, uid, f"ar.album_count > 0 AND {w}", p, "ar.sort_name", a_count, a_off)
    if al_count:
        w, p = library.like_terms("al.search", query)
        result["album"] = library.albums(con, uid, w, p, "al.sort_name", al_count, al_off, child=child)
    if s_count:
        w, p = library.like_terms("t.search", query)
        result["song"] = library.songs(con, uid, w, p, "t.sort_title, t.artist", s_count, s_off)
    return result


@endpoint("search2")
def search2(ctx):
    return {"searchResult2": _search(ctx, True)}


@endpoint("search3")
def search3(ctx):
    return {"searchResult3": _search(ctx, False)}


# ---------------------------------------------------------------- playlists
def _own_playlist(ctx, playlist_id):
    row = library.visible_playlist(ctx.con, playlist_id, ctx.uid)
    if not row:
        raise not_found("Playlist")
    if row["owner_id"] != ctx.uid:
        raise SubsonicError(50, "You can only change your own playlists")
    return row


@endpoint("getPlaylists")
def get_playlists(ctx):
    rows = ctx.con.execute(library.PLAYLIST_SELECT + "WHERE p.owner_id=? OR p.public=1 "
                           "ORDER BY p.owner_id<>?, p.name COLLATE NOCASE", (ctx.uid, ctx.uid)).fetchall()
    return {"playlists": {"playlist": [library.playlist(ctx.con, r, ctx.uid) for r in rows]}}


@endpoint("getPlaylist")
def get_playlist(ctx):
    row = library.visible_playlist(ctx.con, ctx.req("id"), ctx.uid)
    if not row:
        raise not_found("Playlist")
    return {"playlist": library.playlist(ctx.con, row, ctx.uid, with_entries=True)}


@endpoint("createPlaylist")
def create_playlist(ctx):
    con = ctx.con
    song_ids = ctx.all("songId")
    with db.transaction(con):
        if ctx.get("playlistId"):
            row = _own_playlist(ctx, ctx.get("playlistId"))
            pid = row["id"]
            if ctx.get("name"):
                con.execute("UPDATE playlists SET name=? WHERE id=?", (ctx.get("name")[:200], pid))
        else:
            name = ctx.req("name")[:200]
            ts = now()
            pid = con.execute("INSERT INTO playlists(owner_id, name, created_at, updated_at) VALUES (?,?,?,?)",
                              (ctx.uid, name, ts, ts)).lastrowid
        library.set_playlist_tracks(con, pid, song_ids)
        con.execute("UPDATE playlists SET updated_at=? WHERE id=?", (now(), pid))
    row = library.visible_playlist(con, pid, ctx.uid)
    return {"playlist": library.playlist(con, row, ctx.uid, with_entries=True)}


@endpoint("updatePlaylist")
def update_playlist(ctx):
    con = ctx.con
    with db.transaction(con):
        row = _own_playlist(ctx, ctx.req("playlistId"))
        pid = row["id"]
        if ctx.get("name") is not None and ctx.get("name").strip():
            con.execute("UPDATE playlists SET name=? WHERE id=?", (ctx.get("name").strip()[:200], pid))
        if ctx.get("comment") is not None:
            con.execute("UPDATE playlists SET comment=? WHERE id=?", (ctx.get("comment")[:1000], pid))
        if ctx.get("public") is not None:
            con.execute("UPDATE playlists SET public=? WHERE id=?", (int(ctx.bool("public")), pid))
        remove = {int(i) for i in ctx.all("songIndexToRemove") if i.isdecimal() and len(i) < 10}
        add = ctx.all("songIdToAdd")
        if remove or add:
            current = [r[0] for r in con.execute(
                # only songs still in the library: the indexes to remove are positions in what getPlaylist shows
                "SELECT p.track_id FROM playlist_tracks p JOIN tracks t ON t.id = p.track_id "
                "WHERE p.playlist_id=? ORDER BY p.position", (pid,))]
            current = [t for i, t in enumerate(current) if i not in remove] + add
            library.set_playlist_tracks(con, pid, current)
        con.execute("UPDATE playlists SET updated_at=? WHERE id=?", (now(), pid))
    return None


@endpoint("deletePlaylist")
def delete_playlist(ctx):
    row = _own_playlist(ctx, ctx.req("id"))
    ctx.con.execute("DELETE FROM playlists WHERE id=?", (row["id"],))
    return None


# ---------------------------------------------------------------- annotations
def _item_ids(ctx) -> list[str]:
    ids = ctx.all("id") + ctx.all("albumId") + ctx.all("artistId")
    if not ids:
        raise SubsonicError(10, "Required parameter is missing: id")
    return ids[:1000]


@endpoint("star")
def star(ctx):
    ts = now()
    with db.transaction(ctx.con):
        for item in _item_ids(ctx):
            library.annotate(ctx.con, ctx.uid, item, starred_at=ts)
    return None


@endpoint("unstar")
def unstar(ctx):
    with db.transaction(ctx.con):
        for item in _item_ids(ctx):
            library.annotate(ctx.con, ctx.uid, item, starred_at=None)
    return None


@endpoint("setRating")
def set_rating(ctx):
    item = ctx.req("id")
    rating = ctx.int("rating", 0)
    if not 0 <= rating <= 5:
        raise SubsonicError(0, "Rating must be between 0 and 5")
    library.annotate(ctx.con, ctx.uid, item, rating=rating)
    return None


@endpoint("scrobble")
def scrobble(ctx):
    ids = ctx.all("id")
    if not ids:
        raise SubsonicError(10, "Required parameter is missing: id")
    times = ctx.all("time")
    if ctx.bool("submission", True):
        with db.transaction(ctx.con):
            for i, item in enumerate(ids[:200]):
                try:
                    ts = int(times[i]) // 1000 if i < len(times) else now()
                except ValueError:
                    ts = now()
                library.record_play(ctx.con, ctx.uid, item, min(ts, now()) if ts > 0 else now())
    else:
        NOW_PLAYING[ctx.uid] = {"id": ids[0], "time": time.time(), "username": ctx.user["username"],
                                "player": (ctx.get("c") or "Zvuk")[:60]}
    return None


# ---------------------------------------------------------------- play queue (resume on another device)
@endpoint("getPlayQueue")
def get_play_queue(ctx):
    row = ctx.con.execute("SELECT * FROM play_queues WHERE user_id=?", (ctx.uid,)).fetchone()
    if not row:
        return {"playQueue": {}}
    ids = json.loads(row["track_ids"])
    return {"playQueue": {"current": row["current"], "position": row["position_ms"],
                          "username": ctx.user["username"], "changed": iso(row["changed_at"]),
                          "changedBy": row["changed_by"], "entry": library.songs_by_ids(ctx.con, ctx.uid, ids)}}


@endpoint("savePlayQueue")
def save_play_queue(ctx):
    ids = ctx.all("id")[:5000]
    if not ids:
        ctx.con.execute("DELETE FROM play_queues WHERE user_id=?", (ctx.uid,))
        return None
    ctx.con.execute(
        "INSERT INTO play_queues(user_id, track_ids, current, position_ms, changed_at, changed_by) "
        "VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET track_ids=excluded.track_ids, "
        "current=excluded.current, position_ms=excluded.position_ms, changed_at=excluded.changed_at, "
        "changed_by=excluded.changed_by",
        (ctx.uid, json.dumps(ids), ctx.get("current"), ctx.int("position", 0, 0), now(),
         (ctx.get("c") or "")[:60]))
    return None


# ---------------------------------------------------------------- users
def _user_dict(u) -> dict:
    return {"username": u["username"], "email": "", "scrobblingEnabled": True, "adminRole": bool(u["is_admin"]),
            "settingsRole": True, "downloadRole": bool(u["can_download"]), "uploadRole": bool(u["can_upload"]),
            "playlistRole": True, "coverArtRole": False, "commentRole": False, "podcastRole": False,
            "streamRole": True, "jukeboxRole": False, "shareRole": False, "videoConversionRole": False,
            "folder": [1]}


@endpoint("getUser")
def get_user(ctx):
    name = ctx.get("username") or ctx.user["username"]
    if name.lower() != ctx.user["username"].lower():
        ctx.require_admin()
    u = auth.get_user(name)
    if not u:
        raise not_found("User")
    return {"user": _user_dict(u)}


@endpoint("getUsers")
def get_users(ctx):
    ctx.require_admin()
    return {"users": {"user": [_user_dict(u) for u in ctx.con.execute("SELECT * FROM users ORDER BY username")]}}


# ---------------------------------------------------------------- lyrics
_LRC_TIME = re.compile(r"\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]")


def _structured(text: str, artist: str, title: str) -> dict:
    timed, plain, untimed = [], [], False
    for raw in text.splitlines():
        rest, starts = raw, []
        while m := _LRC_TIME.match(rest):  # a repeated line carries several times
            frac = m.group(3) or "0"
            starts.append(int(m.group(1)) * 60000 + int(m.group(2)) * 1000 + int(frac.ljust(3, "0")[:3]))
            rest = rest[m.end():]
        if starts:
            value = rest[1:] if rest[:1].isspace() else rest
            timed += [{"start": ms, "value": value} for ms in starts]
            plain.append(value)
        elif re.match(r"^\s*\[[a-z]+:.*\]\s*$", raw, re.I):
            continue  # LRC metadata like [ar:Artist]
        else:
            untimed = untimed or bool(raw.strip())  # blank lines do not make synced lyrics plain
            plain.append(raw)
    synced = bool(timed) and not untimed
    lines = sorted(timed, key=lambda ln: ln["start"]) if synced else [{"value": v} for v in plain]
    return {"displayArtist": artist, "displayTitle": title, "lang": "xxx", "synced": synced, "line": lines}


@endpoint("getLyrics")
def get_lyrics(ctx):
    artist, title = ctx.get("artist") or "", ctx.get("title") or ""
    row = ctx.con.execute(
        "SELECT artist, title, lyrics FROM tracks WHERE lyrics <> '' AND artist_id=? AND sort_title=? LIMIT 1",
        (make_id("ar", norm(artist)), sort_name(title)),
    ).fetchone() if artist and title else None
    if not row and title:
        for r in ctx.con.execute("SELECT artist, title, lyrics FROM tracks WHERE lyrics <> '' AND search LIKE ? "
                                 "LIMIT 50", (f"%{norm(title)}%",)):
            if norm(r["title"]) == norm(title) and (not artist or norm(r["artist"]) == norm(artist)):
                row = r
                break
    if not row:
        return {"lyrics": {}}
    text = "\n".join(ln.get("value", "") for ln in _structured(row["lyrics"], "", "")["line"])
    return {"lyrics": {"artist": row["artist"], "title": row["title"], "value": text}}


@endpoint("getLyricsBySongId")
def get_lyrics_by_song_id(ctx):
    row = ctx.con.execute("SELECT artist, title, lyrics FROM tracks WHERE id=?", (ctx.req("id"),)).fetchone()
    if not row:
        raise not_found("Song")
    if not row["lyrics"].strip():
        return {"lyricsList": {"structuredLyrics": []}}
    return {"lyricsList": {"structuredLyrics": [_structured(row["lyrics"], row["artist"], row["title"])]}}


# ---------------------------------------------------------------- media
@endpoint("stream")
def stream(ctx):
    return media.stream(ctx)


@endpoint("download")
def download(ctx):
    return media.download(ctx)


@endpoint("getCoverArt")
def get_cover_art(ctx):
    return media.cover(ctx)


@endpoint("getAvatar")
def get_avatar(ctx):
    raise not_found("Avatar")


# ---------------------------------------------------------------- features Zvuk does not offer
@endpoint("getPodcasts")
def _podcasts(ctx):
    return {"podcasts": {}}


@endpoint("getNewestPodcasts")
def _newest_podcasts(ctx):
    return {"newestPodcasts": {}}


@endpoint("getInternetRadioStations")
def _radio(ctx):
    return {"internetRadioStations": {}}


@endpoint("getShares")
def _shares(ctx):
    return {"shares": {}}


@endpoint("getBookmarks")
def _bookmarks(ctx):
    return {"bookmarks": {}}


@endpoint("getChatMessages")
def _chat(ctx):
    return {"chatMessages": {}}


@endpoint("getVideos")
def _videos(ctx):
    return {"videos": {}}

