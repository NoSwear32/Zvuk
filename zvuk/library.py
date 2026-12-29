"""Library queries that return Subsonic-shaped dicts (shared by the Subsonic API and the web API)."""
from __future__ import annotations

import sqlite3

from .scanner import SEP
from .tags import CONTENT_TYPES
from .util import iso, norm

# Every song/album/artist query joins the caller's own annotations (stars, rating, plays).
SONG_SELECT = ("SELECT t.*, a.starred_at, a.rating, a.play_count, a.last_played, s.added_by FROM tracks t "
               "LEFT JOIN annotations a ON a.item_id = t.id AND a.user_id = ? "
               "LEFT JOIN track_sources s ON s.path = t.path ")
ALBUM_SELECT = ("SELECT al.*, a.starred_at, a.rating, a.play_count, a.last_played FROM albums al "
                "LEFT JOIN annotations a ON a.item_id = al.id AND a.user_id = ? ")
ARTIST_SELECT = ("SELECT ar.*, a.starred_at, a.rating, a.play_count, a.last_played FROM artists ar "
                 "LEFT JOIN annotations a ON a.item_id = ar.id AND a.user_id = ? ")
SONG_ORDER = "t.album_id, t.disc, t.track, t.path"


def song(r: sqlite3.Row) -> dict:
    genres = [g for g in r["genres"].split(SEP) if g]
    return {
        "id": r["id"], "parent": r["dir_id"], "isDir": False, "title": r["title"], "album": r["album"],
        "artist": r["artist"], "track": r["track"] or None, "discNumber": r["disc"] or None,
        "year": r["year"] or None, "genre": genres[0] if genres else None, "coverArt": r["album_id"],
        "size": r["size"], "contentType": CONTENT_TYPES.get(r["suffix"], "application/octet-stream"),
        "suffix": r["suffix"], "duration": int(round(r["duration"] or 0)), "bitRate": r["bitrate"] or None,
        "bitDepth": r["bitdepth"] or None, "samplingRate": r["samplerate"] or None,
        "channelCount": r["channels"] or None, "path": r["path"], "isVideo": False,
        "playCount": r["play_count"] or 0, "played": iso(r["last_played"]), "created": iso(r["created_at"]),
        "albumId": r["album_id"], "artistId": r["artist_id"], "type": "music", "mediaType": "song",
        "starred": iso(r["starred_at"]), "userRating": r["rating"] or None,
        "genres": [{"name": g} for g in genres], "displayArtist": r["artist"],
        "displayAlbumArtist": r["album_artist"], "sortName": r["sort_title"],
        "artists": [{"id": r["artist_id"], "name": r["artist"]}],
        "albumArtists": [{"id": r["album_artist_id"], "name": r["album_artist"]}],
        "zvukAddedBy": r["added_by"],  # account name for approved uploads, null for the rest ("Zvuk")
    }


def album(r: sqlite3.Row) -> dict:
    has_cover = bool(r["cover_track_id"] or r["cover_path"])
    return {
        "id": r["id"], "name": r["name"], "title": r["name"], "album": r["name"], "artist": r["artist"],
        "artistId": r["artist_id"], "coverArt": r["id"] if has_cover else None, "songCount": r["song_count"],
        "duration": int(round(r["duration"] or 0)), "created": iso(r["created_at"]), "year": r["year"] or None,
        "genre": r["genre"] or None, "playCount": r["play_count"] or 0, "played": iso(r["last_played"]),
        "starred": iso(r["starred_at"]), "userRating": r["rating"] or None,
        "isCompilation": bool(r["compilation"]), "sortName": r["sort_name"],
        "genres": [{"name": r["genre"]}] if r["genre"] else [], "displayArtist": r["artist"],
        "artists": [{"id": r["artist_id"], "name": r["artist"]}],
    }


def album_child(r: sqlite3.Row) -> dict:
    """An album in the older folder-style shape (getAlbumList, search2, getMusicDirectory)."""
    d = album(r)
    d.update({"parent": r["artist_id"], "isDir": True})
    return d


def artist(r: sqlite3.Row) -> dict:
    return {
        "id": r["id"], "name": r["name"], "coverArt": r["id"] if r["cover_album_id"] else None,
        "albumCount": r["album_count"], "starred": iso(r["starred_at"]), "userRating": r["rating"] or None,
        "sortName": r["sort_name"],
    }


def songs(con, uid: int, where: str = "1", params=(), order: str = SONG_ORDER, limit: int = -1,
          offset: int = 0) -> list[dict]:
    rows = con.execute(f"{SONG_SELECT} WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                       (uid, *params, limit, offset)).fetchall()
    return [song(r) for r in rows]


def songs_by_ids(con, uid: int, ids: list[str]) -> list[dict]:
    """Songs in the given order (duplicates kept, missing ids skipped)."""
    found: dict[str, dict] = {}
    unique = list(dict.fromkeys(ids))
    for i in range(0, len(unique), 500):
        chunk = unique[i:i + 500]
        for r in con.execute(f"{SONG_SELECT} WHERE t.id IN ({','.join('?' * len(chunk))})", (uid, *chunk)):
            found[r["id"]] = song(r)
    return [found[i] for i in ids if i in found]


def albums(con, uid: int, where: str = "1", params=(), order: str = "al.sort_name", limit: int = -1,
           offset: int = 0, child: bool = False) -> list[dict]:
    rows = con.execute(f"{ALBUM_SELECT} WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                       (uid, *params, limit, offset)).fetchall()
    return [album_child(r) if child else album(r) for r in rows]


def artists(con, uid: int, where: str = "1", params=(), order: str = "ar.sort_name", limit: int = -1,
            offset: int = 0) -> list[dict]:
    rows = con.execute(f"{ARTIST_SELECT} WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                       (uid, *params, limit, offset)).fetchall()
    return [artist(r) for r in rows]


def like_terms(column: str, query: str) -> tuple[str, list[str]]:
    """SQL that matches every word of `query` (accent and case insensitive)."""
    words = norm(query.replace('"', " ")).split()
    if not words:
        return "1", []
    esc = [w.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") for w in words[:10]]
    return " AND ".join(f"{column} LIKE ? ESCAPE '\\'" for _ in esc), [f"%{w}%" for w in esc]


# ---------------------------------------------------------------- annotations
def annotate(con, uid: int, item_id: str, **fields) -> None:
    con.execute("INSERT OR IGNORE INTO annotations(user_id, item_id) VALUES (?, ?)", (uid, item_id))
    if fields:
        sets = ", ".join(f"{k}=?" for k in fields)
        con.execute(f"UPDATE annotations SET {sets} WHERE user_id=? AND item_id=?", (*fields.values(), uid, item_id))


def record_play(con, uid: int, track_id: str, played_at: int) -> bool:
    t = con.execute("SELECT album_id, artist_id, album_artist_id FROM tracks WHERE id=?", (track_id,)).fetchone()
    if not t:
        return False
    con.execute("INSERT INTO plays(user_id, track_id, played_at) VALUES (?,?,?)", (uid, track_id, played_at))
    for item in dict.fromkeys((track_id, t["album_id"], t["artist_id"], t["album_artist_id"])):
        con.execute("INSERT OR IGNORE INTO annotations(user_id, item_id) VALUES (?, ?)", (uid, item))
        con.execute("UPDATE annotations SET play_count = play_count + 1, "
                    "last_played = MAX(COALESCE(last_played, 0), ?) WHERE user_id=? AND item_id=?",
                    (played_at, uid, item))
    return True


# ---------------------------------------------------------------- playlists
def playlist(con, r: sqlite3.Row, uid: int, with_entries: bool = False) -> dict:
    stats = con.execute(
        "SELECT COUNT(t.id) AS n, COALESCE(SUM(t.duration), 0) AS d FROM playlist_tracks p "
        "JOIN tracks t ON t.id = p.track_id WHERE p.playlist_id=?", (r["id"],)).fetchone()
    d = {
        "id": str(r["id"]), "name": r["name"], "comment": r["comment"], "owner": r["owner"],
        "public": bool(r["public"]), "songCount": stats["n"], "duration": int(round(stats["d"])),
        "created": iso(r["created_at"]), "changed": iso(r["updated_at"]), "coverArt": f"pl-{r['id']}",
        "readonly": r["owner_id"] != uid,
    }
    if with_entries:
        ids = [x["track_id"] for x in con.execute(
            "SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY position", (r["id"],))]
        d["entry"] = songs_by_ids(con, uid, ids)
    return d


PLAYLIST_SELECT = "SELECT p.*, u.username AS owner FROM playlists p JOIN users u ON u.id = p.owner_id "


def visible_playlist(con, playlist_id, uid: int) -> sqlite3.Row | None:
    try:
        pid = int(str(playlist_id).removeprefix("pl-"))
    except ValueError:
        return None
    if not 0 < pid < 2**62:
        return None
    return con.execute(PLAYLIST_SELECT + "WHERE p.id=? AND (p.owner_id=? OR p.public=1)", (pid, uid)).fetchone()


def set_playlist_tracks(con, playlist_id: int, track_ids: list[str]) -> None:
    existing = set()
    unique = list(dict.fromkeys(track_ids))
    for i in range(0, len(unique), 500):
        chunk = unique[i:i + 500]
        existing.update(r[0] for r in con.execute(
            f"SELECT id FROM tracks WHERE id IN ({','.join('?' * len(chunk))})", chunk))
    con.execute("DELETE FROM playlist_tracks WHERE playlist_id=?", (playlist_id,))
    con.executemany("INSERT INTO playlist_tracks(playlist_id, position, track_id) VALUES (?,?,?)",
                    [(playlist_id, i, t) for i, t in enumerate(t for t in track_ids if t in existing)])
