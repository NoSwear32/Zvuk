"""Who may call what: every web API route and every account-bound Subsonic method."""
from __future__ import annotations

import unittest

from fastapi.testclient import TestClient

from tests.test_zvuk import WEB, Base
from zvuk import auth, db

# (method, path, who is the least allowed). "any": logged in, even with a temporary password.
ROUTES = [
    ("GET", "/api/me", "any"), ("POST", "/api/me/password", "any"),
    ("GET", "/api/library", "user"), ("GET", "/api/uploads", "user"), ("GET", "/api/uploads/x/audio", "user"),
    ("GET", "/api/uploads/x/cover", "user"), ("DELETE", "/api/uploads/x", "user"), ("GET", "/api/years", "user"),
    ("GET", "/api/history", "user"), ("GET", "/api/stats", "user"), ("GET", "/api/dashboard", "user"),
    ("GET", "/api/songs", "user"), ("GET", "/api/browse/albums", "user"), ("GET", "/api/browse/artists", "user"),
    ("PUT", "/api/uploads?name=a.mp3", "uploader"),
    ("GET", "/api/suggestions", "suggester"), ("POST", "/api/suggestions", "suggester"),
    ("DELETE", "/api/suggestions/1", "suggester"),
    ("GET", "/api/users", "admin"), ("POST", "/api/invites", "admin"), ("POST", "/api/invites/1/key", "admin"),
    ("DELETE", "/api/invites/1", "admin"), ("PATCH", "/api/users/1", "admin"), ("POST", "/api/users/1/logout", "admin"),
    ("POST", "/api/users/1/temp-password", "admin"), ("DELETE", "/api/users/1", "admin"),
    ("POST", "/api/library/scan", "admin"), ("PATCH", "/api/tracks/x", "admin"), ("PUT", "/api/uploads/x/cover", "admin"),
    ("POST", "/api/uploads/check", "admin"), ("POST", "/api/uploads/x/lookup", "admin"),
    ("DELETE", "/api/uploads/x/cover", "admin"), ("PATCH", "/api/uploads/x", "admin"),
    ("POST", "/api/uploads/x/approve", "admin"), ("POST", "/api/uploads/x/stage", "admin"),
    ("POST", "/api/uploads/x/reject", "admin"), ("PATCH", "/api/suggestions/1", "admin"),
]


class AccessTests(Base):
    def setUp(self):
        super().setUp()
        self.make_user("plain")
        self.make_user("temp", canUpload=True, canSuggest=True)
        db.get().execute("UPDATE users SET must_change_password=1 WHERE username='temp'")
        self.anon = TestClient(self.app)
        self.plain, self.temp = TestClient(self.app), TestClient(self.app)
        self.login(self.plain, "plain", "password1")
        self.login(self.temp, "temp", "password1")
        for c in (self.anon, self.plain, self.temp):
            self.addCleanup(c.close)

    def call(self, client, method, path, headers=WEB):
        return client.request(method, path, headers=headers, content=b"{}").status_code

    def test_nothing_works_without_logging_in(self):
        for method, path, _ in ROUTES:
            with self.subTest(method=method, path=path):
                self.assertEqual(self.call(self.anon, method, path), 401)

    def test_writes_need_the_web_header(self):
        for method, path, _ in ROUTES:
            if method != "GET":
                with self.subTest(method=method, path=path):
                    self.assertEqual(self.call(self.plain, method, path, headers={}), 403)

    def test_a_plain_user_is_kept_out_of_everything_above_them(self):
        for method, path, need in ROUTES:
            if need in ("uploader", "suggester", "admin"):
                with self.subTest(method=method, path=path):
                    self.assertEqual(self.call(self.plain, method, path), 403)

    def test_a_temporary_password_opens_only_the_password_page(self):
        for method, path, need in ROUTES:
            if need != "any":
                with self.subTest(method=method, path=path):
                    self.assertEqual(self.call(self.temp, method, path), 403)
        self.assertEqual(self.call(self.temp, "GET", "/api/me"), 200)

    def test_the_admin_is_let_through(self):
        self.login()
        for method, path, _ in ROUTES:
            if method == "GET":
                with self.subTest(path=path):
                    self.assertNotIn(self.call(self.client, method, path), (401, 403, 500))

    def test_every_route_of_the_app_is_in_this_list(self):
        from zvuk.webapi import router
        public = {"/api/login", "/api/logout", "/api/invite/check", "/api/invite/redeem",
                  "/api/app", "/api/app/download"}  # the app; uploading it needs its own key (test_app_release)
        listed = {(m, p.split("?")[0]) for m, p, _ in ROUTES}
        for route in router.routes:
            if route.path in public:
                continue
            for method in route.methods:
                pattern = route.path
                concrete = [p for m, p in listed if m == method and len(p.split("/")) == len(pattern.split("/"))
                            and all(a.startswith("{") or a == b for a, b in zip(pattern.split("/"), p.split("/")))]
                self.assertTrue(concrete, (method, pattern))

    def test_locked_and_expired_sessions_stop_working(self):
        self.assertEqual(self.call(self.plain, "GET", "/api/me"), 200)
        db.get().execute("UPDATE users SET locked=1 WHERE username='plain'")
        self.assertEqual(self.call(self.plain, "GET", "/api/me"), 401)
        db.get().execute("UPDATE users SET locked=0 WHERE username='plain'")
        db.get().execute("UPDATE sessions SET expires_at=1")
        self.assertEqual(self.call(self.plain, "GET", "/api/me"), 401)

    def test_a_session_near_its_end_is_extended(self):
        db.get().execute("UPDATE sessions SET expires_at=strftime('%s','now')+60")
        self.assertEqual(self.call(self.plain, "GET", "/api/me"), 200)
        left = db.get().execute("SELECT MAX(expires_at)-strftime('%s','now') FROM sessions").fetchone()[0]
        self.assertGreater(left, 86400)

    def test_cookie_flags_and_tokens_stored_only_as_hashes(self):
        r = self.anon.post("/api/login", json={"username": "plain", "password": "password1"}, headers=WEB)
        cookie = r.headers["set-cookie"].lower()
        for flag in ("httponly", "samesite=strict", "path=/"):
            self.assertIn(flag, cookie)
        token = self.anon.cookies.get(auth.SESSION_COOKIE)
        stored = [row[0] for row in db.get().execute("SELECT token_hash FROM sessions")]
        self.assertNotIn(token, stored)

    def test_passwords_are_not_stored_readable(self):
        for row in db.get().execute("SELECT password_enc FROM users"):
            self.assertNotIn("password1", row[0])

    def test_bad_login_bodies(self):
        for body in (b"", b"[]", b"nonsense", b'"text"'):
            r = self.anon.post("/api/login", content=body, headers=WEB)
            self.assertEqual(r.status_code, 400, body)
        self.assertEqual(self.anon.post("/api/login", json={}, headers=WEB).status_code, 401)

    def test_web_login_is_rate_limited_per_name(self):
        for _ in range(8):
            self.anon.post("/api/login", json={"username": "plain", "password": "no"}, headers=WEB)
        r = self.anon.post("/api/login", json={"username": "plain", "password": "password1"}, headers=WEB)
        self.assertEqual(r.status_code, 429)

    def test_security_headers(self):
        for path in ("/", "/api/me", "/static/js/main.js", "/rest/ping?f=json"):
            headers = self.anon.get(path).headers
            self.assertIn("default-src 'self'", headers["content-security-policy"], path)
            self.assertEqual(headers["x-frame-options"], "DENY")
            self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertEqual(self.anon.get("/static/app.css").headers["cache-control"], "no-cache")
        self.assertEqual(self.anon.get("/healthz").json()["ok"], True)
        for path in ("/docs", "/openapi.json", "/static/../auth.py"):
            self.assertEqual(self.anon.get(path).status_code, 404, path)

    def test_users_see_and_change_only_their_own_uploads(self):
        from tests import fixtures
        self.make_user("ana", canUpload=True)
        ana = TestClient(self.app)
        self.addCleanup(ana.close)
        self.login(ana, "ana", "password1")
        up = ana.put("/api/uploads", params={"name": "a.mp3"}, content=fixtures.MP3_FRAME * 40,
                     headers=WEB).json()["uploads"][0]
        for method, path in (("GET", f"/api/uploads/{up['id']}/audio"), ("GET", f"/api/uploads/{up['id']}/cover"),
                             ("DELETE", f"/api/uploads/{up['id']}")):
            self.assertEqual(self.call(self.plain, method, path), 404, path)
        self.assertEqual(self.plain.get("/api/uploads").json(), [])
        self.assertEqual(self.plain.get("/api/uploads", params={"scope": "done"}).status_code, 403)


class SubsonicAccessTests(Base):
    def setUp(self):
        super().setUp()
        self.make_user("ana")
        self.ana = {"user": "ana", "password": "password1"}
        self.song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]["id"]

    def error(self, method, **params):
        return self.sub(method, expect_ok=False, **self.ana, **params)["error"]["code"]

    def test_admin_only_methods(self):
        for method, params in (("startScan", {}), ("getUsers", {}), ("getUser", {"username": "admin"})):
            self.assertEqual(self.error(method, **params), 50, method)

    def test_own_user_details(self):
        me = self.sub("getUser", **self.ana)["user"]
        self.assertEqual((me["username"], me["adminRole"]), ("ana", False))
        self.assertEqual(self.sub("getUser", **self.ana, username="ANA")["user"]["username"], "ana")

    def test_playlists_of_others_cannot_be_read_or_changed(self):
        pl = self.sub("createPlaylist", name="mine", songId=self.song)["playlist"]["id"]
        self.assertEqual(self.error("getPlaylist", id=pl), 70)
        for method, params in (("updatePlaylist", {"playlistId": pl, "name": "x"}), ("deletePlaylist", {"id": pl}),
                               ("createPlaylist", {"playlistId": pl, "songId": self.song})):
            self.assertEqual(self.error(method, **params), 70, method)
        self.sub("updatePlaylist", playlistId=pl, public="true")
        for method, params in (("updatePlaylist", {"playlistId": pl, "name": "x"}), ("deletePlaylist", {"id": pl}),
                               ("createPlaylist", {"playlistId": pl, "songId": self.song})):
            self.assertEqual(self.error(method, **params), 50, method)
        self.assertEqual(self.sub("getPlaylist", id=pl)["playlist"]["name"], "mine")

    def test_download_right(self):
        query = {"u": "ana", "p": "password1", "id": self.song}
        r = self.client.get("/rest/download", params=query)
        self.assertIn("attachment", r.headers["content-disposition"])
        db.get().execute("UPDATE users SET can_download=0 WHERE username='ana'")
        r = self.client.get("/rest/download", params={**query, "f": "json"})
        self.assertEqual(r.json()["subsonic-response"]["error"]["code"], 50)

    def test_play_queues_are_per_user(self):
        self.sub("savePlayQueue", id=self.song)
        self.assertEqual(self.sub("getPlayQueue", **self.ana)["playQueue"], {})

    def test_locked_users_are_refused(self):
        db.get().execute("UPDATE users SET locked=1 WHERE username='ana'")
        self.assertEqual(self.error("ping"), 40)

    def test_wrong_token_and_missing_password(self):
        for params, code in (({"u": "ana", "t": "0" * 32, "s": "x"}, 40), ({"u": "ana", "t": "abc"}, 10),
                             ({"u": "ana", "p": "enc:zz"}, 40), ({"u": "nobody", "p": "x"}, 40),
                             ({"apiKey": "k"}, 42)):
            r = self.client.get("/rest/ping", params={**params, "f": "json"})
            self.assertEqual(r.json()["subsonic-response"]["error"]["code"], code, params)

    def test_cookie_without_header_reaches_only_media(self):
        self.login()
        for method in ("getSong", "star", "getPlaylists", "savePlayQueue", "scrobble"):
            r = self.client.get(f"/rest/{method}", params={"f": "json", "id": self.song})
            self.assertEqual(r.json()["subsonic-response"]["error"]["code"], 10, method)
        self.assertEqual(self.client.get("/rest/stream", params={"id": self.song}).status_code, 200)


if __name__ == "__main__":
    unittest.main()
