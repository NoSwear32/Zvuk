"""Users, passwords, web sessions and login rate limiting.

Why passwords are stored encrypted and not hashed: the Subsonic API lets apps log in with
token = md5(password + salt). To check that, the server needs the real password, so (like
other Subsonic servers) Zvuk keeps it encrypted with a key that lives only in the data folder.
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from collections import defaultdict, deque

from cryptography.fernet import Fernet, InvalidToken

from . import config, db
from .util import now

log = logging.getLogger("zvuk.auth")

SESSION_COOKIE = "zvuk_session"
USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$")
MIN_PASSWORD = 8


class AuthError(Exception):
    pass


# ---------------------------------------------------------------- password encryption
_fernet: Fernet | None = None


def _cipher() -> Fernet:
    global _fernet
    if _fernet is None:
        path = config.cfg.data_dir / "secret.key"
        if not path.exists():
            key = Fernet.generate_key()
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(key)
        _fernet = Fernet(path.read_bytes().strip())
    return _fernet


def reset_cipher() -> None:  # for tests
    global _fernet
    _fernet = None


def encrypt_password(password: str) -> str:
    return _cipher().encrypt(password.encode("utf-8")).decode("ascii")


def user_password(user: sqlite3.Row) -> str:
    try:
        return _cipher().decrypt(user["password_enc"].encode("ascii")).decode("utf-8")
    except InvalidToken:
        log.error("Cannot decrypt password of %s: data/secret.key was changed or lost", user["username"])
        return secrets.token_hex(32)  # matches nothing


def check_password(user: sqlite3.Row, password: str) -> bool:
    return hmac.compare_digest(user_password(user).encode("utf-8"), password.encode("utf-8"))


def check_token(user: sqlite3.Row, token: str, salt: str) -> bool:
    expected = hashlib.md5((user_password(user) + salt).encode("utf-8")).hexdigest()
    return hmac.compare_digest(expected, token.lower())


# ---------------------------------------------------------------- users
def validate_username(username: str) -> str:
    username = (username or "").strip()
    if not USERNAME_RE.match(username):
        raise AuthError("Username must be 2-32 characters: letters, digits, dot, dash or underscore.")
    return username


def validate_password(password: str) -> str:
    if not isinstance(password, str) or len(password) < MIN_PASSWORD:
        raise AuthError(f"Password must be at least {MIN_PASSWORD} characters.")
    if len(password) > 256:
        raise AuthError("Password is too long.")
    return password


def get_user(username: str) -> sqlite3.Row | None:
    return db.get().execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()


def get_user_by_id(user_id: int) -> sqlite3.Row | None:
    return db.get().execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()


def validate_name(name: str) -> str:
    name = " ".join((name or "").split())
    if not name:
        raise AuthError("Please enter a name.")
    if len(name) > 60:
        raise AuthError("The name is too long (60 characters at most).")
    return name


def create_user(username: str, password: str, *, name: str = "", is_admin=False, can_upload=False,
                can_download=True, can_suggest=False) -> int:
    username = validate_username(username)
    validate_password(password)
    if get_user(username):
        raise AuthError("That username is taken.")
    cur = db.get().execute(
        "INSERT INTO users(username, password_enc, name, is_admin, can_upload, can_download, can_suggest, created_at) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (username, encrypt_password(password), validate_name(name or username), int(is_admin), int(can_upload),
         int(can_download), int(can_suggest), now()),
    )
    return cur.lastrowid


def set_password(user_id: int, password: str, must_change: bool = False) -> None:
    validate_password(password)
    db.get().execute("UPDATE users SET password_enc=?, must_change_password=? WHERE id=?",
                     (encrypt_password(password), int(must_change), user_id))


_TEMP_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O, 1/l/I
_KEY_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
KEY_LENGTH = 40


def temporary_password() -> str:
    """Easy to read out loud, e.g. 'k7Qm-xP2a-Rt9w'."""
    return "-".join("".join(secrets.choice(_TEMP_ALPHABET) for _ in range(4)) for _ in range(3))


def set_temporary_password(user_id: int) -> str:
    pw = temporary_password()
    set_password(user_id, pw, must_change=True)
    db.get().execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return pw


# ---------------------------------------------------------------- invites (accounts claimed with a key)
def _key_hash(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def new_invite_key(invite_id: int, expires_days: int) -> str:
    """Give an invite a fresh key (the old one stops working). Returns the key; only its hash is stored."""
    key = "".join(secrets.choice(_KEY_ALPHABET) for _ in range(KEY_LENGTH))
    ts = now()
    db.get().execute("UPDATE invites SET key_hash=?, expires_days=?, expires_at=?, created_at=? WHERE id=?",
                     (_key_hash(key), expires_days, ts + expires_days * 86400 if expires_days > 0 else None, ts,
                      invite_id))
    return key


def create_invite(name: str, *, created_by: str, expires_days: int, is_admin=False, can_upload=False,
                  can_download=True, can_suggest=False) -> tuple[int, str]:
    name = validate_name(name)
    if expires_days not in (0, 1, 7, 30):
        raise AuthError("Expiry must be 1, 7 or 30 days, or never.")
    invite_id = db.get().execute(
        "INSERT INTO invites(name, key_hash, is_admin, can_upload, can_download, can_suggest, created_at, created_by) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (name, secrets.token_hex(32), int(is_admin), int(can_upload), int(can_download), int(can_suggest), now(),
         created_by)).lastrowid
    return invite_id, new_invite_key(invite_id, expires_days)


def find_invite(key: str) -> sqlite3.Row | None:
    key = (key or "").strip()
    if len(key) != KEY_LENGTH:
        return None
    row = db.get().execute("SELECT * FROM invites WHERE key_hash=?", (_key_hash(key),)).fetchone()
    if row is None or (row["expires_at"] is not None and row["expires_at"] < now()):
        return None
    return row


def redeem_invite(key: str, username: str, password: str) -> int:
    """Create the account from an invite (the key then stops working). Returns the new user id."""
    con = db.get()
    with db.transaction(con):
        inv = find_invite(key)
        if inv is None:
            raise AuthError("This key is not valid or has expired. Ask the admin for a new one.")
        uid = create_user(username, password, name=inv["name"], is_admin=bool(inv["is_admin"]),
                          can_upload=bool(inv["can_upload"]), can_download=bool(inv["can_download"]),
                          can_suggest=bool(inv["can_suggest"]))
        con.execute("DELETE FROM invites WHERE id=?", (inv["id"],))
    return uid


def ensure_admin() -> None:
    """On first start create the admin account so nobody else can claim the server."""
    con = db.get()
    if con.execute("SELECT COUNT(*) FROM users").fetchone()[0]:
        return
    cfg = config.cfg
    password = cfg.admin_password
    generated = False
    if len(password) < MIN_PASSWORD:
        if password:
            log.warning("ZVUK_ADMIN_PASSWORD is shorter than %d characters, generating one instead", MIN_PASSWORD)
        password = secrets.token_urlsafe(12)
        generated = True
    create_user(cfg.admin_user, password, is_admin=True, can_upload=True, can_suggest=True)
    if generated:
        banner = "=" * 64
        log.warning("\n%s\n First start: created admin account\n   username: %s\n   password: %s\n"
                    " Log in and change it under Settings.\n%s", banner, cfg.admin_user, password, banner)
    else:
        log.warning("First start: created admin account %r with the password from ZVUK_ADMIN_PASSWORD", cfg.admin_user)


def touch_user(user_id: int) -> None:
    db.get().execute("UPDATE users SET last_seen=? WHERE id=? AND (last_seen IS NULL OR last_seen < ?)",
                     (now(), user_id, now() - 60))


# ---------------------------------------------------------------- web sessions
def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("ascii", "ignore")).hexdigest()


def create_session(user_id: int, user_agent: str = "") -> str:
    token = secrets.token_urlsafe(32)
    ts = now()
    con = db.get()
    con.execute("DELETE FROM sessions WHERE expires_at < ?", (ts,))
    con.execute("INSERT INTO sessions(token_hash, user_id, created_at, expires_at, user_agent) VALUES (?,?,?,?,?)",
                (_hash(token), user_id, ts, ts + config.cfg.session_days * 86400, (user_agent or "")[:200]))
    return token


def session_user(token: str | None) -> sqlite3.Row | None:
    if not token or len(token) > 100:
        return None
    con = db.get()
    row = con.execute(
        "SELECT u.*, s.expires_at AS session_expires FROM sessions s JOIN users u ON u.id = s.user_id "
        "WHERE s.token_hash=? AND u.locked=0", (_hash(token),)).fetchone()
    if row is None:
        return None
    ts = now()
    if row["session_expires"] < ts:
        con.execute("DELETE FROM sessions WHERE token_hash=?", (_hash(token),))
        return None
    lifetime = config.cfg.session_days * 86400
    if row["session_expires"] - ts < lifetime // 2:  # sliding expiry
        con.execute("UPDATE sessions SET expires_at=? WHERE token_hash=?", (ts + lifetime, _hash(token)))
    return row


def delete_session(token: str | None) -> None:
    if token:
        db.get().execute("DELETE FROM sessions WHERE token_hash=?", (_hash(token),))


def delete_other_sessions(user_id: int, keep_token: str | None) -> None:
    db.get().execute("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", (user_id, _hash(keep_token or "")))


# ---------------------------------------------------------------- brute-force protection
class RateLimiter:
    """Counts failed logins in a sliding window; blocks a key after too many."""

    def __init__(self, max_failures: int, window_s: int):
        self.max = max_failures
        self.window = window_s
        self._fails: dict[str, deque] = defaultdict(deque)
        self._lock = threading.Lock()

    def _trim(self, q: deque, t: float) -> None:
        while q and q[0] < t - self.window:
            q.popleft()

    def blocked(self, key: str) -> bool:
        with self._lock:
            q = self._fails.get(key)
            if not q:
                return False
            self._trim(q, time.monotonic())
            return len(q) >= self.max

    def fail(self, key: str) -> None:
        with self._lock:
            t = time.monotonic()
            q = self._fails[key]
            self._trim(q, t)
            q.append(t)
            if len(self._fails) > 50000:  # bound memory under a flood
                for k in [k for k, v in self._fails.items() if not v or v[-1] < t - self.window]:
                    del self._fails[k]

    def reset(self, key: str) -> None:
        with self._lock:
            self._fails.pop(key, None)


ip_limiter = RateLimiter(max_failures=30, window_s=15 * 60)
user_limiter = RateLimiter(max_failures=8, window_s=15 * 60)


def login_blocked(ip: str, username: str) -> bool:
    return ip_limiter.blocked(ip) or user_limiter.blocked(f"{ip}|{username.lower()}")


def login_failed(ip: str, username: str) -> None:
    ip_limiter.fail(ip)
    user_limiter.fail(f"{ip}|{username.lower()}")
    log.info("Failed login for %r from %s", username, ip)


def login_ok(ip: str, username: str) -> None:
    user_limiter.reset(f"{ip}|{username.lower()}")
