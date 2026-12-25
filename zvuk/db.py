"""SQLite storage. One connection per thread, WAL mode so the scanner never blocks readers."""
from __future__ import annotations

import hashlib
import sqlite3
import threading
from contextlib import contextmanager

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_enc TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    can_upload INTEGER NOT NULL DEFAULT 0,
    can_download INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    name TEXT NOT NULL DEFAULT '',
    locked INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    can_suggest INTEGER NOT NULL DEFAULT 0
);

-- Accounts that were created by the admin but not claimed yet. Only a hash of the key is stored.
CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    is_admin INTEGER NOT NULL DEFAULT 0,
    can_upload INTEGER NOT NULL DEFAULT 0,
    can_download INTEGER NOT NULL DEFAULT 1,
    can_suggest INTEGER NOT NULL DEFAULT 0,
    expires_days INTEGER NOT NULL DEFAULT 7,   -- 0 = never
    expires_at INTEGER,                        -- NULL = never
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS suggestions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    artist TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'awaiting',  -- awaiting | checking | working | accepted | rejected
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    reviewed_by TEXT
);
CREATE INDEX IF NOT EXISTS suggestions_user ON suggestions(user_id, created_at);

-- Which account a song in the library came from (approved uploads). Songs not listed here are "from Zvuk".
CREATE TABLE IF NOT EXISTS track_sources (
    path TEXT PRIMARY KEY,
    added_by TEXT NOT NULL
);

-- The admin's corrections to library songs. They replace the file's tags in Zvuk; the file is not changed.
CREATE TABLE IF NOT EXISTS track_edits (
    path TEXT PRIMARY KEY,
    data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT
);

CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,          -- relative to the music folder, '/' separated
    dir_id TEXT NOT NULL,
    mtime REAL NOT NULL,
    size INTEGER NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    artist_id TEXT NOT NULL,
    album_artist TEXT NOT NULL,
    album_artist_id TEXT NOT NULL,
    album TEXT NOT NULL,
    album_id TEXT NOT NULL,
    track INTEGER NOT NULL DEFAULT 0,
    disc INTEGER NOT NULL DEFAULT 0,
    year INTEGER NOT NULL DEFAULT 0,
    genres TEXT NOT NULL DEFAULT '',    -- '\x1f' separated
    compilation INTEGER NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    bitrate INTEGER NOT NULL DEFAULT 0, -- kbps
    samplerate INTEGER NOT NULL DEFAULT 0,
    channels INTEGER NOT NULL DEFAULT 0,
    bitdepth INTEGER NOT NULL DEFAULT 0,
    codec TEXT NOT NULL DEFAULT '',
    suffix TEXT NOT NULL,
    has_cover INTEGER NOT NULL DEFAULT 0,
    lyrics TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    search TEXT NOT NULL DEFAULT '',
    sort_title TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tracks_album ON tracks(album_id, disc, track);
CREATE INDEX IF NOT EXISTS tracks_artist ON tracks(artist_id);
CREATE INDEX IF NOT EXISTS tracks_album_artist ON tracks(album_artist_id);
CREATE INDEX IF NOT EXISTS tracks_dir ON tracks(dir_id);
CREATE INDEX IF NOT EXISTS tracks_sort ON tracks(sort_title);

CREATE TABLE IF NOT EXISTS track_genres (
    track_id TEXT NOT NULL,
    genre TEXT NOT NULL,
    PRIMARY KEY (track_id, genre)
);
CREATE INDEX IF NOT EXISTS track_genres_genre ON track_genres(genre COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    artist TEXT NOT NULL,
    artist_id TEXT NOT NULL,
    year INTEGER NOT NULL DEFAULT 0,
    genre TEXT NOT NULL DEFAULT '',
    song_count INTEGER NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    compilation INTEGER NOT NULL DEFAULT 0,
    cover_track_id TEXT,
    cover_path TEXT,
    created_at INTEGER NOT NULL,
    search TEXT NOT NULL DEFAULT '',
    sort_name TEXT NOT NULL DEFAULT '',
    artist_sort TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS albums_artist ON albums(artist_id);
CREATE INDEX IF NOT EXISTS albums_sort ON albums(sort_name);
CREATE INDEX IF NOT EXISTS albums_created ON albums(created_at);

CREATE TABLE IF NOT EXISTS artists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_name TEXT NOT NULL DEFAULT '',
    search TEXT NOT NULL DEFAULT '',
    album_count INTEGER NOT NULL DEFAULT 0,
    song_count INTEGER NOT NULL DEFAULT 0,
    cover_album_id TEXT
);
CREATE INDEX IF NOT EXISTS artists_sort ON artists(sort_name);

CREATE TABLE IF NOT EXISTS dirs (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    parent_id TEXT,
    name TEXT NOT NULL,
    cover_path TEXT
);
CREATE INDEX IF NOT EXISTS dirs_parent ON dirs(parent_id);

-- Per-user data about songs, albums and artists. Keyed by stable ids, so it survives rescans.
CREATE TABLE IF NOT EXISTS annotations (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    starred_at INTEGER,
    rating INTEGER NOT NULL DEFAULT 0,
    play_count INTEGER NOT NULL DEFAULT 0,
    last_played INTEGER,
    PRIMARY KEY (user_id, item_id)
);

CREATE TABLE IF NOT EXISTS plays (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL,
    played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plays_user ON plays(user_id, played_at);

CREATE TABLE IF NOT EXISTS playlists (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    comment TEXT NOT NULL DEFAULT '',
    public INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    track_id TEXT NOT NULL,
    PRIMARY KEY (playlist_id, position)
);

CREATE TABLE IF NOT EXISTS play_queues (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    track_ids TEXT NOT NULL,
    current TEXT,
    position_ms INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER NOT NULL,
    changed_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    username TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    suffix TEXT NOT NULL,
    duration REAL NOT NULL DEFAULT 0,
    bitrate INTEGER NOT NULL DEFAULT 0,
    tags TEXT NOT NULL,                 -- JSON, the values that will be written on approval
    guessed TEXT NOT NULL DEFAULT '[]', -- JSON list of tag names guessed from the file name
    has_cover INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
    stage TEXT NOT NULL DEFAULT 'awaiting',  -- while pending: awaiting | checking | working
    note TEXT NOT NULL DEFAULT '',
    final_path TEXT,
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    reviewed_by TEXT
);
CREATE INDEX IF NOT EXISTS uploads_status ON uploads(status, created_at);
CREATE INDEX IF NOT EXISTS uploads_user ON uploads(user_id, created_at);
"""

_local = threading.local()


def _open() -> sqlite3.Connection:
    con = sqlite3.connect(config.cfg.db_path, timeout=30, isolation_level=None, check_same_thread=False)
    con.row_factory = sqlite3.Row
    # a random order that stays put while one seed is paged through
    con.create_function("shuffle_key", 2,
                        lambda i, seed: hashlib.blake2b(f"{seed}:{i}".encode(), digest_size=8).digest(),
                        deterministic=True)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA busy_timeout=30000")
    return con


def get() -> sqlite3.Connection:
    """The calling thread's connection (created on first use)."""
    con = getattr(_local, "con", None)
    if con is None or getattr(_local, "path", None) != config.cfg.db_path:
        con = _open()
        _local.con = con
        _local.path = config.cfg.db_path
    return con


def new_connection() -> sqlite3.Connection:
    """A private connection for long jobs (the scanner)."""
    return _open()


@contextmanager
def transaction(con: sqlite3.Connection | None = None):
    con = con or get()
    con.execute("BEGIN IMMEDIATE")
    try:
        yield con
    except BaseException:
        con.execute("ROLLBACK")
        raise
    else:
        con.execute("COMMIT")


# Columns added after the first release: (table, column, definition). Added to older databases on start.
_ADDED_COLUMNS = [
    ("uploads", "stage", "TEXT NOT NULL DEFAULT 'awaiting'"),
    ("users", "name", "TEXT NOT NULL DEFAULT ''"),
    ("users", "locked", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "must_change_password", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "can_suggest", "INTEGER NOT NULL DEFAULT 0"),
]


def init() -> None:
    con = get()
    # Older databases: add new columns first (the schema's new indexes/tables may rely on them).
    for table, column, definition in _ADDED_COLUMNS:
        have = {r["name"] for r in con.execute(f"PRAGMA table_info({table})")}
        if have and column not in have:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    con.executescript(SCHEMA)
    con.execute("UPDATE suggestions SET status = CASE status WHEN 'open' THEN 'awaiting' WHEN 'added' THEN 'accepted' "
                "WHEN 'declined' THEN 'rejected' ELSE status END WHERE status IN ('open','added','declined')")
    con.execute("UPDATE users SET name = username WHERE name = ''")
    con.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '2')")
    con.execute("UPDATE meta SET value='2' WHERE key='schema_version'")


def meta_get(key: str, default: str | None = None) -> str | None:
    row = get().execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def meta_set(key: str, value: str) -> None:
    get().execute("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                  (key, value))
