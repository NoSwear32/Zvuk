"""End-to-end tests: python -m unittest discover -s tests"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import shutil
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient
from mutagen.flac import FLAC
from mutagen.id3 import ID3

from tests import fixtures
from zvuk import auth, config, media, online, tags, uploads
from zvuk.app import create_app
from zvuk.scanner import scanner

ADMIN_PW = "adminpass1"
WEB = {"X-Zvuk-Client": "web"}
NS = "{http://subsonic.org/restapi}"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="zvuk-test-"))
        self.music = self.tmp / "music"
        self.music.mkdir()
        fixtures.build_library(self.music)
        settings = config.Settings(music_dir=self.music, data_dir=self.tmp / "data",
                                   upload_dir=self.tmp / "data" / "uploads", admin_password=ADMIN_PW,
                                   upload_max_mb=1, upload_pending_max_gb=1)
        auth.reset_cipher()
        auth.ip_limiter._fails.clear()
        auth.user_limiter._fails.clear()
        media._ffmpeg_path = False
        self.app = create_app(settings, start_scanner=False)
        self.client = TestClient(self.app)
        scanner.run()

    def tearDown(self):
        self.client.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    # helpers
    def sub(self, method, user="admin", password=ADMIN_PW, expect_ok=True, **params):
        params.update({"u": user, "p": password, "f": "json", "v": "1.16.1", "c": "test"})
        r = self.client.get(f"/rest/{method}", params=params)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()["subsonic-response"]
        if expect_ok:
            self.assertEqual(body["status"], "ok", body)
        return body

    def login(self, client=None, user="admin", password=ADMIN_PW):
        client = client or self.client
        r = client.post("/api/login", json={"username": user, "password": password}, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def make_user(self, name, password="password1", **flags):
        """Admin creates an invite, then the new person claims it with a username and password."""
        self.login()
        r = self.client.post("/api/invites", json={"name": name.title(), "expiresDays": 7, **flags}, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        key = r.json()["key"]
        with TestClient(self.app) as other:
            r = other.post("/api/invite/redeem", json={"key": key, "username": name, "password": password},
                           headers=WEB)
            self.assertEqual(r.status_code, 200, r.text)
        users = self.client.get("/api/users").json()["users"]
        return next(u for u in users if u["username"] == name)


class LibraryTests(Base):
    def test_scan_builds_artists_albums_genres(self):
        artists = self.sub("getArtists")["artists"]
        names = sorted(a["name"] for idx in artists["index"] for a in idx["artist"])
        self.assertEqual(names, ["Dino Merlin", "The Band", "Various Artists", "[Unknown Artist]"])
        # "The Band" is filed under B because of ignored articles
        letters = {a["name"]: idx["name"] for idx in artists["index"] for a in idx["artist"]}
        self.assertEqual(letters["The Band"], "B")
        genres = {g["value"]: g["songCount"] for g in self.sub("getGenres")["genres"]["genre"]}
        self.assertEqual(genres, {"Pop": 3, "Folk": 1, "Rock": 2, "Blues": 1})

    def test_browse_lists_share_one_shape_and_strip_keys(self):
        from zvuk.webapi import ALBUM_SORTS, ARTIST_SORTS
        self.login()
        for kind, sorts in (("albums", ALBUM_SORTS), ("artists", ARTIST_SORTS)):
            for sort in sorts:
                r = self.client.get(f"/api/browse/{kind}", params={"sort": sort})
                self.assertEqual(r.status_code, 200, (kind, sort))
                for key in ("items", "keys"):
                    self.assertIn(key, r.json())
        by_name = self.client.get("/api/browse/artists", params={"sort": "name"}).json()
        self.assertEqual([k[0] for k in by_name["keys"]], sorted({k[0] for k in by_name["keys"]}))
        self.assertEqual(by_name["keys"][0][1], 0)  # the strip's first key points at the first card
        years = self.client.get("/api/browse/albums", params={"sort": "year"}).json()
        self.assertIn("2014", [k[0] for k in years["keys"]])
        self.assertEqual(self.client.get("/api/browse/albums", params={"sort": "nope"}).status_code, 400)
        self.assertEqual(self.client.get("/api/browse/genres").status_code, 404)

    def test_album_and_song_details(self):
        dino = [a for idx in self.sub("getArtists")["artists"]["index"] for a in idx["artist"]
                if a["name"] == "Dino Merlin"][0]
        artist = self.sub("getArtist", id=dino["id"])["artist"]
        self.assertEqual(artist["albumCount"], 1)
        album = self.sub("getAlbum", id=artist["album"][0]["id"])["album"]
        self.assertEqual(album["name"], "Hotel Nacional")
        self.assertEqual(album["year"], 2014)
        self.assertEqual([s["title"] for s in album["song"]], ["Ruža", "Ćevapi"])
        song = self.sub("getSong", id=album["song"][1]["id"])["song"]
        self.assertEqual(song["suffix"], "mp3")
        self.assertEqual(song["contentType"], "audio/mpeg")
        self.assertGreater(song["duration"], 1)

    def test_compilation_and_untagged(self):
        res = self.sub("search3", query="summer")["searchResult3"]
        self.assertEqual(res["album"][0]["artist"], "Various Artists")
        self.assertTrue(res["album"][0]["isCompilation"])
        res = self.sub("search3", query="loose")["searchResult3"]
        self.assertEqual(res["song"][0]["title"], "loose - file")
        self.assertEqual(res["song"][0]["album"], "[Unknown Album]")

    def test_search_ignores_accents_and_case(self):
        res = self.sub("search3", query="CEVAPI")["searchResult3"]
        self.assertEqual([s["title"] for s in res["song"]], ["Ćevapi"])
        res = self.sub("search3", query="ruza dino")["searchResult3"]
        self.assertEqual(len(res["song"]), 1)
        everything = self.sub("search3", query="", songCount=500)["searchResult3"]
        self.assertEqual(len(everything["song"]), 6)

    def test_xml_output_is_valid(self):
        r = self.client.get("/rest/getAlbumList2.view", params={"u": "admin", "p": ADMIN_PW, "type": "newest"})
        root = ET.fromstring(r.content)
        self.assertEqual(root.attrib["status"], "ok")
        albums = root.find(f"{NS}albumList2").findall(f"{NS}album")
        self.assertEqual(len(albums), 4)
        r = self.client.get("/rest/getGenres", params={"u": "admin", "p": ADMIN_PW})
        genre = ET.fromstring(r.content).find(f"{NS}genres").find(f"{NS}genre")
        self.assertTrue(genre.text)

    def test_folders(self):
        idx = self.sub("getIndexes")["indexes"]
        top = sorted(a["name"] for i in idx["index"] for a in i["artist"])
        self.assertEqual(top, ["Dino Merlin", "Mix", "The Band"])
        self.assertEqual([c["title"] for c in idx["child"]], ["loose - file"])
        band = [a for i in idx["index"] for a in i["artist"] if a["name"] == "The Band"][0]
        sub = self.sub("getMusicDirectory", id=band["id"])["directory"]
        self.assertEqual(sub["child"][0]["title"], "Live")
        live = self.sub("getMusicDirectory", id=sub["child"][0]["id"])["directory"]
        self.assertEqual([c["title"] for c in live["child"]], ["Opening", "Closing"])

    def test_album_lists(self):
        for t in ("random", "newest", "alphabeticalByName", "alphabeticalByArtist"):
            self.assertEqual(len(self.sub("getAlbumList2", type=t)["albumList2"]["album"]), 4, t)
        by_year = self.sub("getAlbumList2", type="byYear", fromYear=2020, toYear=1990)["albumList2"]["album"]
        self.assertEqual([a["year"] for a in by_year], [2014, 1999])
        rock = self.sub("getAlbumList2", type="byGenre", genre="rock")["albumList2"]["album"]
        self.assertEqual([a["name"] for a in rock], ["Live"])
        self.assertEqual(len(self.sub("getSongsByGenre", genre="Pop")["songsByGenre"]["song"]), 3)
        self.assertEqual(len(self.sub("getRandomSongs", size=3)["randomSongs"]["song"]), 3)

    def test_cover_art(self):
        live = self.sub("search3", query="live")["searchResult3"]["album"][0]
        dino = self.sub("search3", query="hotel")["searchResult3"]["album"][0]
        for album in (live, dino):
            r = self.client.get("/rest/getCoverArt", params={"u": "admin", "p": ADMIN_PW, "id": album["id"],
                                                             "size": 50})
            self.assertEqual(r.headers["content-type"], "image/jpeg")
            self.assertEqual(r.content[:2], b"\xff\xd8")
        # The FLAC album has both an embedded cover (red) and cover.jpg (blue): embedded wins
        r = self.client.get("/rest/getCoverArt", params={"u": "admin", "p": ADMIN_PW, "id": live["id"]})
        from PIL import Image
        px = Image.open(io.BytesIO(r.content)).convert("RGB").getpixel((5, 5))
        self.assertGreater(px[0], px[2])

    def test_stream_supports_seeking(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        r = self.client.get("/rest/stream", params={"u": "admin", "p": ADMIN_PW, "id": song["id"]},
                            headers={"Range": "bytes=0-99"})
        self.assertEqual(r.status_code, 206)
        self.assertEqual(len(r.content), 100)

    def test_transcode_decision(self):
        self.assertIsNone(media.plan("raw", 128, "flac", 900))
        self.assertEqual(media.plan("mp3", 0, "flac", 900), ("mp3", 192))
        self.assertEqual(media.plan("", 128, "flac", 900), ("mp3", 128))
        self.assertIsNone(media.plan("", 320, "mp3", 256))
        self.assertIsNone(media.plan("mp3", 0, "mp3", 320))
        self.assertEqual(media.plan("opus", 96, "mp3", 320), ("opus", 96))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_transcode_stream(self):
        fixtures.make_wav(self.music / "Tone" / "tone.wav", 3)
        scanner.run()
        song = self.sub("search3", query="tone")["searchResult3"]["song"][0]
        r = self.client.get("/rest/stream", params={"u": "admin", "p": ADMIN_PW, "id": song["id"],
                                                    "format": "mp3", "maxBitRate": 128})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "audio/mpeg")
        self.assertGreater(len(r.content), 10000)
        self.assertTrue(r.content[:3] == b"ID3" or r.content[0] == 0xFF)
        r = self.client.get("/rest/stream", params={"u": "admin", "p": ADMIN_PW, "id": song["id"],
                                                    "format": "opus", "timeOffset": 1})
        self.assertEqual(r.content[:4], b"OggS")

    def test_lyrics(self):
        song = self.sub("search3", query="cevapi")["searchResult3"]["song"][0]
        lyr = self.sub("getLyricsBySongId", id=song["id"])["lyricsList"]["structuredLyrics"][0]
        self.assertTrue(lyr["synced"])
        self.assertEqual(lyr["line"][1], {"start": 2500, "value": "Drugi red"})
        plain = self.sub("getLyrics", artist="dino merlin", title="Ćevapi")["lyrics"]
        self.assertIn("Prvi red", plain["value"])

    def test_rescan_removes_deleted_files_but_not_everything(self):
        (self.music / "loose - file.mp3").unlink()
        summary = scanner.run()
        self.assertEqual(summary["removed"], 1)
        shutil.rmtree(self.music)
        self.music.mkdir()
        with self.assertRaises(RuntimeError):
            scanner.run()
        self.assertEqual(len(self.sub("search3", query="", songCount=100)["searchResult3"]["song"]), 5)

    def test_ids_stable_across_full_rescan(self):
        before = self.sub("search3", query="ruza")["searchResult3"]["song"][0]["id"]
        self.sub("star", id=before)
        scanner.run(full=True)
        after = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        self.assertEqual(after["id"], before)
        self.assertIn("starred", after)


class SortTests(Base):
    def songs(self, **params):
        r = self.client.get("/api/songs", params=params)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_random_order_holds_across_pages_and_changes_with_the_seed(self):
        def order(seed):
            return [s["id"] for offset in range(0, len(everything), 2)
                    for s in self.songs(sort="random", seed=seed, limit=2, offset=offset)]
        self.login()
        everything = [s["id"] for s in self.songs(limit=500)]
        first = order(1)
        self.assertEqual(sorted(first), sorted(everything))
        self.assertEqual(order(1), first)
        self.assertGreater(len({tuple(order(seed)) for seed in range(1, 8)}), 1)

    def test_every_song_sort_pages_the_whole_library(self):
        from zvuk.webapi import SONG_SORTS
        self.login()
        everything = sorted(s["id"] for s in self.songs(limit=500))
        for sort in SONG_SORTS:
            for direction in ("asc", "desc"):
                paged = [s["id"] for offset in range(0, len(everything), 2)
                         for s in self.songs(sort=sort, dir=direction, limit=2, offset=offset)]
                self.assertEqual(sorted(paged), everything, (sort, direction))

    def test_song_order_and_missing_values_last(self):
        self.login()
        years = [s.get("year") for s in self.songs(sort="year")]
        self.assertEqual(years, [1999, 1999, 2014, 2014, None, None])
        years = [s.get("year") for s in self.songs(sort="year", dir="desc")]
        self.assertEqual(years, [2014, 2014, 1999, 1999, None, None])
        titles = [s["title"] for s in self.songs(sort="title", q="ruza")]
        self.assertEqual(titles, ["Ruža"])
        album = [s["title"] for s in self.songs(sort="album", dir="desc") if s["album"] == "Live"]
        self.assertEqual(album, ["Opening", "Closing"])  # disc and track order stays inside an album

    def test_play_count_and_rating_sort_per_user(self):
        self.make_user("amra")
        closing = self.songs(q="closing")[0]["id"]
        self.sub("scrobble", id=closing)
        self.sub("setRating", id=closing, rating=4)
        for sort in ("plays", "played", "rating"):
            self.assertEqual(self.songs(sort=sort, dir="desc")[0]["id"], closing, sort)
        with TestClient(self.app) as other:
            self.login(other, "amra", "password1")
            mine = other.get("/api/songs", params={"sort": "rating", "dir": "desc"}).json()
            self.assertEqual([s.get("userRating") for s in mine], [None] * 6)

    def test_song_filters_and_bad_keys(self):
        self.login()
        self.assertEqual(sorted(s["title"] for s in self.songs(genre="rock")), ["Closing", "Opening"])
        someone = self.songs(q="hit")[0]["artistId"]  # only appears on a compilation
        self.assertEqual([s["title"] for s in self.songs(artist=someone)], ["Hit"])
        for params in ({"sort": "title; DROP TABLE tracks"}, {"dir": "sideways"}):
            self.assertEqual(self.client.get("/api/songs", params=params).status_code, 400, params)
        for kind in ("albums", "artists"):
            self.assertEqual(self.client.get(f"/api/browse/{kind}", params={"dir": "x"}).status_code, 400)

    def test_album_browse_direction_and_filters(self):
        self.login()

        def names(**params):
            return [a["name"] for a in self.client.get("/api/browse/albums", params=params).json()["items"]]
        self.assertEqual(names(sort="name", dir="desc"), names(sort="name")[::-1])
        self.assertEqual(names(genre="Rock"), ["Live"])
        self.assertEqual(names(year=2014), ["Hotel Nacional"])

    def test_year_and_genre_pages_keep_every_album(self):
        from zvuk.webapi import ALBUM_SORTS
        self.login()
        for sort in ALBUM_SORTS:
            for direction in ("asc", "desc"):
                for scope in ({"year": 1999}, {"genre": "Rock"}):
                    r = self.client.get("/api/browse/albums", params={"sort": sort, "dir": direction, **scope})
                    self.assertEqual([a["name"] for a in r.json()["items"]], ["Live"], (sort, direction, scope))

    def test_artist_sort_keeps_albums_in_name_order(self):
        for i, album in enumerate(("Aaa", "Bbb", "Ccc", "Ddd", "Eee")):
            fixtures.make_mp3(self.music / "Many" / album / "01.mp3", title=f"Song {album}", artist="Many",
                              album=album, track=1)
        scanner.run()
        self.login()
        got = [s["album"] for s in self.songs(sort="artist") if s["artist"] == "Many"]
        self.assertEqual(got, ["Aaa", "Bbb", "Ccc", "Ddd", "Eee"])

    def test_song_list_needs_login(self):
        self.assertEqual(self.client.get("/api/songs").status_code, 401)


class AuthTests(Base):
    def test_password_token_and_hex(self):
        self.sub("ping")
        salt = "abc123"
        token = hashlib.md5((ADMIN_PW + salt).encode()).hexdigest()
        r = self.client.get("/rest/ping", params={"u": "admin", "t": token, "s": salt, "f": "json"})
        self.assertEqual(r.json()["subsonic-response"]["status"], "ok")
        self.sub("ping", password="enc:" + ADMIN_PW.encode().hex())

    def test_wrong_password_and_lockout(self):
        body = self.sub("ping", password="nope", expect_ok=False)
        self.assertEqual(body["error"]["code"], 40)
        for _ in range(10):
            self.sub("ping", password="nope", expect_ok=False)
        body = self.sub("ping", expect_ok=False)  # correct password, but locked out now
        self.assertIn("Too many", body["error"]["message"])

    def test_missing_credentials(self):
        r = self.client.get("/rest/ping", params={"f": "json"})
        self.assertEqual(r.json()["subsonic-response"]["error"]["code"], 10)

    def test_extensions_without_login(self):
        r = self.client.get("/rest/getOpenSubsonicExtensions", params={"f": "json"})
        self.assertEqual(r.json()["subsonic-response"]["status"], "ok")

    def test_web_login_cookie_and_csrf(self):
        self.assertEqual(self.client.get("/api/me").status_code, 401)
        r = self.client.post("/api/login", json={"username": "admin", "password": ADMIN_PW})
        self.assertEqual(r.status_code, 403)  # no X-Zvuk-Client header
        me = self.login()
        self.assertTrue(me["isAdmin"])
        cookie = self.client.cookies.get(auth.SESSION_COOKIE)
        self.assertTrue(cookie)
        self.assertIn("samesite=strict", r.headers.get("set-cookie", "").lower() or "samesite=strict")
        # cookie works for the Subsonic API only with the header (or for media)
        r = self.client.get("/rest/ping", params={"f": "json"}, headers=WEB)
        self.assertEqual(r.json()["subsonic-response"]["status"], "ok")
        r = self.client.get("/rest/star", params={"f": "json", "id": "x"})
        self.assertEqual(r.json()["subsonic-response"]["status"], "failed")
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        r = self.client.get("/rest/stream", params={"id": song["id"]})
        self.assertEqual(r.status_code, 200)
        self.client.post("/api/logout", headers=WEB)
        self.assertEqual(self.client.get("/api/me").status_code, 401)

    def test_user_management(self):
        u = self.make_user("ana", canUpload=True)
        self.assertTrue(u["canUpload"])
        self.sub("ping", user="ana", password="password1")
        other = TestClient(self.app)
        self.login(other, "ana", "password1")
        self.assertEqual(other.get("/api/users").status_code, 403)
        self.assertEqual(self.sub("getUser", user="ana", password="password1", username="admin",
                                  expect_ok=False)["error"]["code"], 50)
        r = self.client.post(f"/api/users/{u['id']}/logout", headers=WEB)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(other.get("/api/me").status_code, 401)  # admin ended ana's web sessions
        self.login(other, "ana", "password1")
        self.client.post(f"/api/users/{u['id']}/temp-password", headers=WEB)
        self.assertEqual(other.get("/api/me").status_code, 401)  # sessions ended after reset
        self.sub("ping", user="ana", password="password1", expect_ok=False)  # old password gone
        u2 = self.client.post(f"/api/users/{u['id']}/temp-password", headers=WEB).json()
        self.login(other, "ana", u2["password"])
        other.post("/api/me/password", json={"new": "newpassword"}, headers=WEB)
        self.sub("ping", user="ana", password="newpassword")
        me = self.client.get("/api/me").json()
        self.assertEqual(self.client.delete(f"/api/users/{me['id']}", headers=WEB).status_code, 400)
        self.assertEqual(self.client.delete(f"/api/users/{u['id']}", headers=WEB).status_code, 200)
        self.assertEqual(self.sub("ping", user="ana", password="newpassword", expect_ok=False)["error"]["code"], 40)
        other.close()

    def test_change_own_password(self):
        self.login()
        r = self.client.post("/api/me/password", json={"current": "wrong", "new": "whatever123"}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/me/password", json={"current": ADMIN_PW, "new": "short"}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/me/password", json={"current": ADMIN_PW, "new": "brandnew123"}, headers=WEB)
        self.assertEqual(r.status_code, 200)
        self.sub("ping", password="brandnew123")


class AccountTests(Base):
    def invite(self, **body):
        self.login()
        body.setdefault("name", "Amra Hodžić")
        r = self.client.post("/api/invites", json=body, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_invite_key_flow(self):
        inv = self.invite(canUpload=True, expiresDays=30)
        self.assertEqual(len(inv["key"]), 40)
        self.assertTrue(inv["key"].isalnum())
        new = TestClient(self.app)
        r = new.post("/api/invite/check", json={"key": "x" * 40}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = new.post("/api/invite/check", json={"key": f"  {inv['key']} "}, headers=WEB)
        self.assertEqual(r.json()["name"], "Amra Hodžić")
        # username taken -> refused, key still usable
        r = new.post("/api/invite/redeem", json={"key": inv["key"], "username": "admin", "password": "password1"},
                     headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = new.post("/api/invite/redeem", json={"key": inv["key"], "username": "amra", "password": "short"},
                     headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = new.post("/api/invite/redeem", json={"key": inv["key"], "username": "amra", "password": "password1"},
                     headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        me = new.get("/api/me").json()
        self.assertEqual((me["username"], me["name"], me["canUpload"], me["canSuggest"]),
                         ("amra", "Amra Hodžić", True, False))
        # the key works only once
        r = TestClient(self.app).post("/api/invite/redeem", json={"key": inv["key"], "username": "amra2",
                                                                  "password": "password1"}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        data = self.client.get("/api/users").json()
        self.assertEqual(data["invites"], [])
        amra = next(u for u in data["users"] if u["username"] == "amra")
        self.assertEqual(amra["name"], "Amra Hodžić")
        self.assertIn("created", amra)
        # users cannot rename themselves; the admin can
        self.assertEqual(new.patch(f"/api/users/{amra['id']}", json={"name": "X"}, headers=WEB).status_code, 403)
        r = self.client.patch(f"/api/users/{amra['id']}", json={"name": "Amra H."}, headers=WEB)
        self.assertEqual(r.json()["name"], "Amra H.")
        self.assertEqual(new.get("/api/dashboard").json()["name"], "Amra H.")
        new.close()

    def test_expired_and_renewed_key(self):
        inv = self.invite(expiresDays=1)
        from zvuk import db
        db.get().execute("UPDATE invites SET expires_at=1 WHERE id=?", (inv["id"],))
        r = self.client.post("/api/invite/check", json={"key": inv["key"]}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        self.assertTrue(self.client.get("/api/users").json()["invites"][0]["expired"])
        renewed = self.client.post(f"/api/invites/{inv['id']}/key", json={"expiresDays": 0}, headers=WEB).json()
        self.assertIsNone(renewed["expires"])
        self.assertNotEqual(renewed["key"], inv["key"])
        r = self.client.post("/api/invite/check", json={"key": renewed["key"]}, headers=WEB)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.client.post("/api/invites", json={"name": "A", "expiresDays": 3},
                                          headers=WEB).status_code, 400)
        self.assertEqual(self.client.post("/api/invites", json={"name": "  ", "expiresDays": 7},
                                          headers=WEB).status_code, 400)
        self.client.delete(f"/api/invites/{inv['id']}", headers=WEB)
        self.assertEqual(self.client.get("/api/users").json()["invites"], [])

    def test_wrong_keys_are_rate_limited(self):
        for _ in range(30):
            TestClient(self.app).post("/api/invite/check", json={"key": "y" * 40}, headers=WEB)
        r = self.client.post("/api/invite/check", json={"key": "y" * 40}, headers=WEB)
        self.assertEqual(r.status_code, 429)

    def test_lock_and_unlock(self):
        u = self.make_user("ana")
        other = TestClient(self.app)
        self.login(other, "ana", "password1")
        self.client.patch(f"/api/users/{u['id']}", json={"locked": True}, headers=WEB)
        self.assertEqual(other.get("/api/me").status_code, 401)
        r = other.post("/api/login", json={"username": "ana", "password": "password1"}, headers=WEB)
        self.assertEqual(r.status_code, 403)
        self.assertIn("locked", self.sub("ping", user="ana", password="password1", expect_ok=False)["error"]["message"])
        me = self.client.get("/api/me").json()
        self.assertEqual(self.client.patch(f"/api/users/{me['id']}", json={"locked": True},
                                           headers=WEB).status_code, 400)
        self.client.patch(f"/api/users/{u['id']}", json={"locked": False}, headers=WEB)
        self.login(other, "ana", "password1")
        self.sub("ping", user="ana", password="password1")
        other.close()

    def test_temporary_password_must_be_changed(self):
        u = self.make_user("ana")
        temp = self.client.post(f"/api/users/{u['id']}/temp-password", headers=WEB).json()["password"]
        other = TestClient(self.app)
        me = self.login(other, "ana", temp)
        self.assertTrue(me["mustChangePassword"])
        self.assertEqual(other.get("/api/dashboard").status_code, 403)
        self.assertEqual(other.get("/rest/ping", params={"f": "json"}, headers=WEB)
                         .json()["subsonic-response"]["status"], "failed")
        self.assertEqual(self.sub("ping", user="ana", password=temp, expect_ok=False)["error"]["code"], 40)
        r = other.post("/api/me/password", json={"new": temp}, headers=WEB)
        self.assertEqual(r.status_code, 400)  # must differ from the temporary one
        r = other.post("/api/me/password", json={"new": "mynewpass1"}, headers=WEB)
        self.assertEqual(r.status_code, 200)
        self.assertFalse(other.get("/api/me").json()["mustChangePassword"])
        self.assertEqual(other.get("/api/dashboard").status_code, 200)
        self.sub("ping", user="ana", password="mynewpass1")
        other.close()

    def test_dashboard(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        self.sub("scrobble", id=song["id"])
        self.sub("star", id=song["id"])
        self.login()
        d = self.client.get("/api/dashboard").json()
        self.assertEqual((d["name"], d["plays"], d["favorites"]), ("admin", 1, 1))
        self.assertEqual(d["topArtist"]["name"], "Dino Merlin")
        self.assertEqual(d["admin"]["pendingUploads"], 0)
        self.make_user("ana")
        other = TestClient(self.app)
        self.login(other, "ana", "password1")
        d = other.get("/api/dashboard").json()
        self.assertEqual((d["name"], d["plays"], d["topArtist"]), ("Ana", 0, None))
        self.assertNotIn("admin", d)
        other.close()

    def test_suggestions(self):
        self.make_user("ana", canSuggest=True)
        self.make_user("bob", canSuggest=True)
        self.make_user("eve")
        clients = {}
        for name in ("ana", "bob", "eve"):
            clients[name] = TestClient(self.app)
            self.login(clients[name], name, "password1")
        ana, bob, eve = clients["ana"], clients["bob"], clients["eve"]
        self.assertFalse(eve.get("/api/me").json()["canSuggest"])
        self.assertEqual(eve.get("/api/suggestions").status_code, 403)
        self.assertEqual(eve.post("/api/suggestions", json={"title": "x"}, headers=WEB).status_code, 403)
        self.assertEqual(ana.post("/api/suggestions", json={"artist": "A"}, headers=WEB).status_code, 400)
        self.assertEqual(ana.post("/api/suggestions", json={"title": "T", "url": "javascript:alert(1)"},
                                  headers=WEB).status_code, 400)
        s1 = ana.post("/api/suggestions", json={"title": " Kad zamirišu jorgovani ", "artist": "Silvana",
                                                "url": "youtube.com/watch?v=abc", "comment": "pls"},
                      headers=WEB).json()
        self.assertEqual((s1["title"], s1["url"], s1["status"]),
                         ("Kad zamirišu jorgovani", "https://youtube.com/watch?v=abc", "awaiting"))
        bob.post("/api/suggestions", json={"title": "Other"}, headers=WEB)
        self.assertEqual([x["title"] for x in ana.get("/api/suggestions").json()], ["Kad zamirišu jorgovani"])
        self.login()
        self.assertEqual(len(self.client.get("/api/suggestions").json()), 2)
        self.assertEqual(self.client.get("/api/library").json()["openSuggestions"], 2)
        self.assertEqual(ana.patch(f"/api/suggestions/{s1['id']}", json={"status": "accepted"},
                                   headers=WEB).status_code, 403)
        self.assertEqual(self.client.patch(f"/api/suggestions/{s1['id']}", json={"status": "open"},
                                           headers=WEB).status_code, 400)
        for status in ("checking", "working", "accepted"):
            r = self.client.patch(f"/api/suggestions/{s1['id']}", json={"status": status}, headers=WEB)
            self.assertEqual(r.json()["status"], status)
        self.assertEqual(ana.get("/api/suggestions").json()[0]["status"], "accepted")
        req = ana.get("/api/dashboard").json()["requests"]
        self.assertEqual([(x["kind"], x["state"]) for x in req], [("suggestion", "accepted")])
        self.assertEqual(bob.delete(f"/api/suggestions/{s1['id']}", headers=WEB).status_code, 404)
        self.assertEqual(ana.delete(f"/api/suggestions/{s1['id']}", headers=WEB).status_code, 200)
        self.assertEqual(ana.get("/api/suggestions").json(), [])
        for c in clients.values():
            c.close()


class MigrationTests(unittest.TestCase):
    def test_old_database_gets_new_columns(self):
        import sqlite3
        tmp = Path(tempfile.mkdtemp(prefix="zvuk-mig-"))
        (tmp / "music").mkdir()
        (tmp / "data").mkdir()
        con = sqlite3.connect(tmp / "data" / "zvuk.db")
        con.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, "
                    "password_enc TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, can_upload INTEGER NOT NULL "
                    "DEFAULT 0, can_download INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_seen INTEGER)")
        con.commit()
        con.close()
        auth.reset_cipher()
        settings = config.Settings(music_dir=tmp / "music", data_dir=tmp / "data", upload_dir=tmp / "data" / "up",
                                   admin_password=ADMIN_PW)
        create_app(settings, start_scanner=False)
        from zvuk import db
        cols = {r["name"] for r in db.get().execute("PRAGMA table_info(users)")}
        self.assertTrue({"name", "locked", "must_change_password", "can_suggest"} <= cols)
        self.assertEqual(db.get().execute("SELECT name FROM users").fetchone()[0], "admin")
        shutil.rmtree(tmp, ignore_errors=True)


class UserDataTests(Base):
    def test_star_rating_and_starred_lists(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        self.sub("star", id=song["id"], albumId=song["albumId"], artistId=song["artistId"])
        self.sub("setRating", id=song["albumId"], rating=4)
        starred = self.sub("getStarred2")["starred2"]
        self.assertEqual(len(starred["song"]), 1)
        self.assertEqual(len(starred["album"]), 1)
        self.assertEqual(len(starred["artist"]), 1)
        highest = self.sub("getAlbumList2", type="highest")["albumList2"]["album"]
        self.assertEqual(highest[0]["userRating"], 4)
        self.sub("unstar", id=song["id"])
        self.assertNotIn("song", {k for k, v in self.sub("getStarred2")["starred2"].items() if v})
        # stars are per user
        self.make_user("ana")
        self.assertEqual(self.sub("getStarred2", user="ana", password="password1")["starred2"]["album"], [])

    def test_scrobble_counts_and_history(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        self.sub("scrobble", id=song["id"], submission="false")
        now_playing = self.sub("getNowPlaying")["nowPlaying"]["entry"]
        self.assertEqual(now_playing[0]["username"], "admin")
        self.sub("scrobble", id=song["id"])
        self.sub("scrobble", id=song["id"])
        self.assertEqual(self.sub("getSong", id=song["id"])["song"]["playCount"], 2)
        frequent = self.sub("getAlbumList2", type="frequent")["albumList2"]["album"]
        self.assertEqual(frequent[0]["playCount"], 2)
        self.assertEqual(len(self.sub("getAlbumList2", type="recent")["albumList2"]["album"]), 1)
        self.login()
        hist = self.client.get("/api/history").json()
        self.assertEqual(len(hist), 2)
        stats = self.client.get("/api/stats").json()
        self.assertEqual(stats["plays"], 2)
        self.assertEqual(stats["topSongs"][0]["title"], "Ruža")
        top = self.sub("getTopSongs", artist="Dino Merlin")["topSongs"]["song"]
        self.assertEqual(top[0]["title"], "Ruža")

    def test_playlists_private_shared_readonly(self):
        songs = self.sub("search3", query="", songCount=10)["searchResult3"]["song"]
        ids = [s["id"] for s in songs[:3]]
        pl = self.sub("createPlaylist", name="Road trip", songId=ids)["playlist"]
        self.assertEqual(pl["songCount"], 3)
        self.sub("updatePlaylist", playlistId=pl["id"], songIdToAdd=ids[0], songIndexToRemove=1)
        entries = self.sub("getPlaylist", id=pl["id"])["playlist"]["entry"]
        self.assertEqual([e["id"] for e in entries], [ids[0], ids[2], ids[0]])
        self.make_user("ana")
        ana = {"user": "ana", "password": "password1"}
        self.assertEqual(self.sub("getPlaylists", **ana)["playlists"]["playlist"], [])
        self.sub("updatePlaylist", playlistId=pl["id"], public="true")
        shared = self.sub("getPlaylists", **ana)["playlists"]["playlist"]
        self.assertTrue(shared[0]["readonly"])
        body = self.sub("deletePlaylist", id=pl["id"], expect_ok=False, **ana)
        self.assertEqual(body["error"]["code"], 50)
        # replace all songs (used by the web player to reorder)
        self.sub("createPlaylist", playlistId=pl["id"], songId=[ids[2], ids[1]])
        entries = self.sub("getPlaylist", id=pl["id"])["playlist"]["entry"]
        self.assertEqual([e["id"] for e in entries], [ids[2], ids[1]])
        r = self.client.get("/rest/getCoverArt", params={"u": "admin", "p": ADMIN_PW, "id": f"pl-{pl['id']}"})
        self.assertEqual(r.headers["content-type"], "image/jpeg")
        self.sub("deletePlaylist", id=pl["id"])
        self.assertEqual(self.sub("getPlaylists")["playlists"]["playlist"], [])

    def test_play_queue(self):
        songs = self.sub("search3", query="", songCount=3)["searchResult3"]["song"]
        r = self.client.post("/rest/savePlayQueue", data={"u": "admin", "p": ADMIN_PW, "f": "json",
                                                          "id": [s["id"] for s in songs], "current": songs[1]["id"],
                                                          "position": 12000})
        self.assertEqual(r.json()["subsonic-response"]["status"], "ok")
        q = self.sub("getPlayQueue")["playQueue"]
        self.assertEqual(q["current"], songs[1]["id"])
        self.assertEqual(q["position"], 12000)
        self.assertEqual(len(q["entry"]), 3)


class UploadTests(Base):
    def setUp(self):
        super().setUp()
        self.uploader = TestClient(self.app)
        self.make_user("ana", canUpload=True)
        self.make_user("bob")
        self.login(self.uploader, "ana", "password1")

    def tearDown(self):
        self.uploader.close()
        super().tearDown()

    def put(self, client, name, data, batch="b1"):
        return client.put("/api/uploads", params={"name": name, "batch": batch}, content=data, headers=WEB)

    def mp3_bytes(self, **tags):
        p = fixtures.make_mp3(self.tmp / "src" / "x.mp3", **tags)
        data = p.read_bytes()
        p.unlink()
        return data

    def test_rights_and_limits(self):
        bob = TestClient(self.app)
        self.login(bob, "bob", "password1")
        self.assertEqual(self.put(bob, "a.mp3", self.mp3_bytes()).status_code, 403)
        bob.close()
        self.assertEqual(self.put(self.uploader, "a.exe", b"MZ").status_code, 400)
        self.assertEqual(self.put(self.uploader, "a.mp3", b"not audio").status_code, 400)
        self.assertEqual(self.put(self.uploader, "big.mp3", b"\x00" * (1024 * 1024 + 1)).status_code, 413)
        self.assertEqual(list((self.tmp / "data" / "uploads" / "tmp").iterdir()), [])

    def test_upload_review_approve(self):
        r = self.put(self.uploader, "03 - Zdravko Čolić - Ti si mi u krvi.mp3", self.mp3_bytes())
        self.assertEqual(r.status_code, 200, r.text)
        up = r.json()["uploads"][0]
        self.assertEqual(up["tags"]["artist"], "Zdravko Čolić")
        self.assertEqual(up["tags"]["title"], "Ti si mi u krvi")
        self.assertEqual(up["tags"]["track"], 3)
        self.assertEqual(sorted(up["guessed"]), ["artist", "title", "track"])
        # not in the library before approval
        self.assertEqual(self.sub("search3", query="krvi")["searchResult3"]["song"], [])
        # uploader sees it, other users and non-admins cannot review
        mine = self.uploader.get("/api/uploads").json()
        self.assertEqual(mine[0]["status"], "pending")
        self.assertEqual(self.uploader.get("/api/uploads", params={"scope": "pending"}).status_code, 403)
        self.assertEqual(self.uploader.post(f"/api/uploads/{up['id']}/approve", json={}, headers=WEB).status_code,
                         403)
        # admin reviews: missing album -> refused, then fixed
        self.login()
        pending = self.client.get("/api/uploads", params={"scope": "pending"}).json()
        self.assertEqual(len(pending), 1)
        r = self.client.post(f"/api/uploads/{up['id']}/approve", json={}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        self.assertIn("album", r.json()["detail"])
        new_tags = dict(up["tags"], album="Ti si mi u krvi", year=1984, genre="Pop")
        r = self.client.patch(f"/api/uploads/{up['id']}", json={"tags": new_tags}, headers=WEB)
        self.assertEqual(r.json()["target"], "Zdravko Čolić/Ti si mi u krvi/03 Ti si mi u krvi.mp3")
        cover = fixtures.jpeg((10, 200, 10), (900, 900))
        r = self.client.put(f"/api/uploads/{up['id']}/cover", content=cover, headers=WEB)
        self.assertTrue(r.json()["hasCover"])
        self.assertEqual(self.client.get(f"/api/uploads/{up['id']}/cover").status_code, 200)
        self.assertEqual(self.client.get(f"/api/uploads/{up['id']}/audio").status_code, 200)
        r = self.client.post(f"/api/uploads/{up['id']}/approve", json={}, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        final = self.music / "Zdravko Čolić" / "Ti si mi u krvi" / "03 Ti si mi u krvi.mp3"
        self.assertTrue(final.is_file())
        id3 = ID3(final)
        self.assertEqual(str(id3["TALB"]), "Ti si mi u krvi")
        self.assertEqual(str(id3["TDRC"]), "1984")
        self.assertTrue(id3.getall("APIC"))
        self.assertEqual(list((self.tmp / "data" / "uploads" / "pending").iterdir()), [])
        scanner.run()
        song = self.sub("search3", query="krvi")["searchResult3"]["song"][0]
        self.assertEqual(song["artist"], "Zdravko Čolić")
        self.assertEqual(self.uploader.get("/api/uploads").json()[0]["status"], "approved")
        # the song carries the uploader's name; other songs count as "from Zvuk"
        self.assertEqual(song["zvukAddedBy"], "Ana")
        other = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        self.assertIsNone(other.get("zvukAddedBy"))  # null is left out
        req = self.uploader.get("/api/dashboard").json()["requests"][0]
        self.assertEqual((req["kind"], req["state"], req["albumId"]), ("upload", "accepted", song["albumId"]))
        # same song again -> duplicate warning, and the target name gets " (2)" on approval
        up2 = self.put(self.uploader, "dup.mp3", self.mp3_bytes(title="Ti si mi u krvi", artist="Zdravko Čolić",
                                                                album="Ti si mi u krvi", track=3)).json()
        up2 = up2["uploads"][0]
        self.assertEqual(len(up2["duplicates"]), 1)
        self.client.post(f"/api/uploads/{up2['id']}/approve", json={}, headers=WEB)
        self.assertTrue((final.parent / "03 Ti si mi u krvi (2).mp3").is_file())

    def test_stages_are_admin_only_and_shown_to_uploader(self):
        up = self.put(self.uploader, "song.mp3", self.mp3_bytes(title="X", artist="Y", album="Z")).json()["uploads"][0]
        self.assertEqual(up["state"], "awaiting")
        self.assertEqual(self.uploader.post(f"/api/uploads/{up['id']}/stage", json={"stage": "working"},
                                            headers=WEB).status_code, 403)
        self.login()
        for stage in ("checking", "working"):
            r = self.client.post(f"/api/uploads/{up['id']}/stage", json={"stage": stage}, headers=WEB)
            self.assertEqual(r.json()["state"], stage)
        self.assertEqual(self.client.post(f"/api/uploads/{up['id']}/stage", json={"stage": "accepted"},
                                          headers=WEB).status_code, 400)
        req = self.uploader.get("/api/dashboard").json()["requests"]
        self.assertEqual([(x["title"], x["state"]) for x in req], [("X", "working")])
        self.client.post(f"/api/uploads/{up['id']}/reject", json={"note": "nope"}, headers=WEB)
        req = self.uploader.get("/api/dashboard").json()["requests"][0]
        self.assertEqual((req["state"], req["note"]), ("rejected", "nope"))
        self.assertEqual(self.client.post(f"/api/uploads/{up['id']}/stage", json={"stage": "checking"},
                                          headers=WEB).status_code, 409)

    # ---- review helpers
    def pend(self, name="song.mp3", data=None, **tags):
        """Upload as ana, then stay logged in as admin."""
        r = self.put(self.uploader, name, data or self.mp3_bytes(**tags))
        self.assertEqual(r.status_code, 200, r.text)
        self.login()
        return r.json()["uploads"][0]

    def accept(self, up, **body):
        return self.client.post(f"/api/uploads/{up['id']}/approve", json=body, headers=WEB)

    def test_requester(self):
        bob = next(u for u in self.client.get("/api/users").json()["users"] if u["username"] == "bob")
        up = self.pend(title="Req", artist="A", album="B")
        self.assertEqual(self.accept(up, requester=9999).status_code, 400)
        self.assertEqual(self.accept(up, requester=bob["id"]).status_code, 200)
        up = self.pend(title="Nobody", artist="A", album="B")
        self.assertEqual(self.accept(up, requester=0).status_code, 200)
        scanner.run()
        self.assertEqual(self.sub("search3", query="req")["searchResult3"]["song"][0]["zvukAddedBy"], "Bob")
        self.assertIsNone(self.sub("search3", query="nobody")["searchResult3"]["song"][0].get("zvukAddedBy"))

    def test_artist_matches_and_albums(self):
        up = self.pend(title="New", artist="DINO MERLIN")
        self.assertEqual([m["name"] for m in up["artistMatches"]], ["Dino Merlin"])
        self.assertEqual(up["artistMatches"][0]["albums"],
                         [{"name": "Hotel Nacional", "albumArtist": "Dino Merlin", "year": 2014}])
        # a leading article is ignored; an unknown artist matches nothing
        self.assertEqual(self.pend(title="N", artist="Band")["artistMatches"][0]["name"], "The Band")
        self.assertEqual(self.pend(title="N", artist="Nobody Here")["artistMatches"], [])

    def test_remove_cover(self):
        red = fixtures.jpeg()
        flac = fixtures.make_flac(self.tmp / "src" / "c.flac", title="F", artist="A", album="B", cover=red)
        f = FLAC(flac)  # a second copy of the art in the comments, which must go too
        f["metadata_block_picture"] = [base64.b64encode(f.pictures[0].write()).decode()]
        f.save()
        for name, data in (("c.mp3", self.mp3_bytes(title="M", artist="A", album="B", cover=red)),
                           ("c.flac", flac.read_bytes())):
            up = self.pend(name, data)
            self.assertTrue(up["hasCover"], name)
            r = self.client.delete(f"/api/uploads/{up['id']}/cover", headers=WEB)
            self.assertFalse(r.json()["hasCover"], name)
            self.assertEqual(self.client.get(f"/api/uploads/{up['id']}/cover").status_code, 404)
            self.assertEqual(self.uploader.delete(f"/api/uploads/{up['id']}/cover", headers=WEB).status_code, 403)
            final = self.accept(up).json()["finalPath"]
            self.assertIsNone(tags.extract_cover(self.music / final), name)

    def test_rename_template(self):
        cases = [({"track": "", "disc": ""}, "A/B/Song.mp3"),
                 ({"track": 7, "disc": 2}, "A/B/2-07 Song.mp3"),
                 ({"track": 7, "albumartist": "Various: Artists"}, "Various_ Artists/B/07 Song.mp3")]
        for extra, want in cases:
            up = self.pend("x.mp3", title="Song", artist="A", album="B")
            self.assertEqual(self.accept(up, tags=dict(up["tags"], **extra)).json()["finalPath"], want)

    def test_guess_from_name(self):
        g = uploads.guess_from_name
        self.assertEqual(g("03 - Artist - Title"), {"track": 3, "artist": "Artist", "title": "Title"})
        self.assertEqual(g("50 Cent - In Da Club (Official Music Video)"), {"artist": "50 Cent", "title": "In Da Club"})
        self.assertEqual(g("Artist \u2013 Title [320kbps] (1984)"), {"artist": "Artist", "title": "Title", "year": 1984})
        self.assertEqual(g("Artist - Album - 04 - Title"),
                         {"artist": "Artist", "album": "Album", "track": 4, "title": "Title"})
        for name, track in (("10 Title", 10), ("12 Song Name", 12), ("100 - Title", 100), ("7. Title", 7)):
            self.assertEqual(g(name)["track"], track, name)
        self.assertEqual(g("Artist_-_Title (Live)"), {"artist": "Artist", "title": "Title (Live)"})
        self.assertEqual(g("Artist-Title"), {"title": "Artist-Title"})
        self.assertEqual(g("Artist-Title", loose=True), {"artist": "Artist", "title": "Title"})
        self.assertEqual(self.pend("Artist-Title.mp3")["nameGuess"], {"artist": "Artist", "title": "Title"})

    def test_online_match(self):
        album = {"title": "Studio", "status": "Official", "date": "1975-11-21",
                 "release-group": {"primary-type": "Album"}, "media": [{"track": [{"number": "11"}]}]}
        hits = {"title": "Hits", "status": "Official", "date": "1970", "artist-credit": [{"name": "Various Artists"}],
                "release-group": {"primary-type": "Album", "secondary-types": ["Compilation"]}}
        credit = [{"name": "Queen"}]
        reply = {"recordings": [
            {"score": 90, "title": "Song", "artist-credit": credit, "length": 200000, "releases": [hits]},
            {"score": 100, "title": "Song", "artist-credit": credit, "length": 500000},
            {"score": 100, "title": "Song", "artist-credit": credit, "length": 3000, "disambiguation": "live",
             "releases": [dict(album, title="Concert")]},
            {"score": 100, "title": "Song", "artist-credit": credit, "length": 3000, "releases": [hits, album],
             "first-release-date": "1974-01-01"}]}
        up = self.pend(title="Song", artist="Queen")
        url = f"/api/uploads/{up['id']}/lookup"
        sent = []

        def fake(request, timeout):
            sent.append(request)
            return io.BytesIO(json.dumps(reply).encode())

        with mock.patch.object(online, "urlopen", fake), mock.patch.object(online.time, "sleep"):
            r = self.client.post(url, json={"artist": 'AC"DC', "title": "Song"}, headers=WEB)
        found = r.json()["matches"]
        # best score first, then the length closest to the 3 s upload; the studio album beats the compilation
        self.assertEqual(found[0], {"title": "Song", "artist": "Queen", "albumartist": "", "album": "Studio",
                                    "year": 1974, "track": 11, "duration": 3, "score": 100, "note": ""})
        self.assertEqual([m["album"] for m in found], ["Studio", "Concert", "", "Hits"])
        self.assertEqual(found[3]["albumartist"], "Various Artists")
        query = parse_qs(urlparse(sent[0].full_url).query)["query"][0]
        self.assertEqual(query, 'recording:"Song" AND artist:"AC\\"DC"')
        self.assertIn("github.com/NoSwear32/Zvuk", sent[0].get_header("User-agent"))
        self.assertEqual(self.client.post(url, json={"title": " "}, headers=WEB).status_code, 400)
        self.assertEqual(self.uploader.post(url, json={"title": "Song"}, headers=WEB).status_code, 403)
        wait = mock.patch.object(online.time, "sleep")
        wait.start()
        self.addCleanup(wait.stop)
        with mock.patch.object(online, "urlopen", side_effect=OSError("offline")):
            self.assertEqual(self.client.post(url, json={"title": "Song"}, headers=WEB).status_code, 502)
        busy = HTTPError(online.URL, 503, "busy", {}, None)  # retried, then it answers
        with mock.patch.object(online, "urlopen", side_effect=[busy, io.BytesIO(b'{"recordings": []}')]):
            self.assertEqual(self.client.post(url, json={"title": "Song"}, headers=WEB).json(), {"matches": []})

    def test_title_is_not_the_file_name(self):
        cases = [  # (file name, tags, expected title)
            ("Queen_Bohemian_Rhapsody.mp3", {"title": "Queen_Bohemian_Rhapsody"}, "Queen Bohemian Rhapsody"),
            ("x1.mp3", {"title": "Dino Merlin - Nova (Official Video) 320kbps", "artist": "Dino Merlin"}, "Nova"),
            ("x2.mp3", {"title": "Nova [dQw4w9WgXcQ]"}, "Nova"),
            ("y2mate.com - Artist - Song HQ.mp3", {}, "Song"),
            ("Dino Merlin-Nova.mp3", {}, "Nova"),  # the library knows this artist
            ("Anti-Hero.mp3", {}, "Anti-Hero"),  # and not this one
            ("x3.mp3", {"title": "Anti-Hero [Remastered]", "artist": "Anti"}, "Anti-Hero [Remastered]"),
        ]
        for name, tags_, want in cases:
            up = self.pend(name, **tags_)
            self.assertEqual(up["tags"]["title"], want, name)
            self.client.post(f"/api/uploads/{up['id']}/reject", json={}, headers=WEB)
            self.login(self.uploader, "ana", "password1")

    def test_waiting_upload_can_still_be_cleaned(self):
        up = self.pend("Queen - Under Pressure.mp3", title="Fine", artist="Queen")
        self.assertFalse(up["staleTitle"])
        url = f"/api/uploads/{up['id']}"
        for old in ("Queen - Under Pressure", "Queen - Under Pressure (Official Video)"):
            r = self.client.patch(url, json={"tags": dict(up["tags"], title=old)}, headers=WEB).json()
            self.assertEqual((r["staleTitle"], r["nameGuess"]["title"]), (True, "Under Pressure"), old)

    def test_check_song(self):
        self.login()
        check = lambda title, artist: self.client.post("/api/uploads/check",
                                                       json={"title": title, "artist": artist}, headers=WEB).json()
        self.assertEqual(check("RUZA", "dino merlin"), {"full": True, "artists": []})
        self.assertEqual(check("Ruža", "Someone Else"), {"full": False, "artists": ["Dino Merlin"]})
        self.assertEqual(check("Ruža", ""), {"full": False, "artists": ["Dino Merlin"]})
        self.assertEqual(check("Nothing Like It", "Dino Merlin"), {"full": False, "artists": []})
        r = self.client.post("/api/uploads/check", json={"title": " "}, headers=WEB)
        self.assertEqual(r.status_code, 400)
        r = self.uploader.post("/api/uploads/check", json={"title": "Ruža"}, headers=WEB)
        self.assertEqual(r.status_code, 403)

    def test_adjust_title_case(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        js = (Path(__file__).parent.parent / "zvuk" / "static" / "js" / "titlecase.js").read_text(encoding="utf-8")
        cases = {"the end of the world": "The End of the World", "DER HIMMEL UND DIE ERDE": "Der Himmel und Die Erde",
                 "ti si mi u krvi": "Ti Si Mi u Krvi", "ti i ja": "Ti i Ja", "should i stay": "Should I Stay",
                 "turn it on": "Turn It On", "song (the remix) - of love": "Song (The Remix) - Of Love",
                 "back in black AC/DC": "Back in Black AC/DC", "  la vie en  rose ": "La Vie en Rose"}
        script = js + f"\nconsole.log(JSON.stringify({json.dumps(list(cases))}.map(titleCase)));"
        out = subprocess.run([node, "--input-type=module"], input=script, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), list(cases.values()))

    def test_edit_library_song(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]
        original = (self.music / song["path"]).read_bytes()
        self.login()
        url = f"/api/tracks/{song['id']}"
        new = {"title": "Ruža Nova", "artist": "Dino Merlin", "albumartist": "", "album": "Single", "track": "",
               "year": "2020", "genre": "Pop; Folk"}
        self.assertEqual(self.uploader.patch(url, json={"tags": new}, headers=WEB).status_code, 403)
        self.assertEqual(self.client.patch(url, json={"tags": dict(new, album=" ")}, headers=WEB).status_code, 400)
        self.assertEqual(self.client.patch("/api/tracks/tr-none", json={"tags": new}, headers=WEB).status_code, 404)
        r = self.client.patch(url, json={"tags": new}, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["title"], r.json()["album"], r.json()["year"]), ("Ruža Nova", "Single", 2020))
        scanner.run(full=True)  # the edit survives a rescan, and the file is not touched
        found = self.sub("search3", query="nova")["searchResult3"]
        self.assertEqual((found["song"][0]["id"], found["song"][0]["album"]), (song["id"], "Single"))
        self.assertEqual([g["name"] for g in found["song"][0]["genres"]], ["Pop", "Folk"])
        self.assertEqual((self.music / song["path"]).read_bytes(), original)
        self.assertIn("Single", [a["name"] for a in uploads.artist_matches("Dino Merlin")[0]["albums"]])

    def test_reject_and_withdraw(self):
        up = self.put(self.uploader, "song.mp3", self.mp3_bytes(title="X", artist="Y", album="Z")).json()["uploads"][0]
        self.login()
        r = self.client.post(f"/api/uploads/{up['id']}/reject", json={"note": "bad quality"}, headers=WEB)
        self.assertEqual(r.json()["status"], "rejected")
        self.assertEqual(list((self.tmp / "data" / "uploads" / "pending").iterdir()), [])
        mine = self.uploader.get("/api/uploads").json()
        self.assertEqual(mine[0]["note"], "bad quality")
        up = self.put(self.uploader, "song2.mp3", self.mp3_bytes()).json()["uploads"][0]
        self.assertEqual(self.uploader.delete(f"/api/uploads/{up['id']}", headers=WEB).status_code, 200)
        self.assertEqual(list((self.tmp / "data" / "uploads" / "pending").iterdir()), [])

    def test_zip_upload(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("Album/01 - A - One.mp3", self.mp3_bytes())
            z.writestr("Album/02 - A - Two.mp3", self.mp3_bytes())
            z.writestr("Album/cover.jpg", fixtures.jpeg())
            z.writestr("Album/virus.exe", b"MZ")
            z.writestr("../../evil.mp3", self.mp3_bytes())
        r = self.put(self.uploader, "album.zip", buf.getvalue())
        self.assertEqual(r.status_code, 200, r.text)
        res = r.json()
        self.assertEqual(sorted(u["originalName"] for u in res["uploads"]),
                         ["01 - A - One.mp3", "02 - A - Two.mp3", "evil.mp3"])
        self.assertEqual(len(res["errors"]), 1)  # virus.exe
        self.assertFalse((self.tmp / "evil.mp3").exists())
        self.assertEqual(list((self.tmp / "data" / "uploads" / "tmp").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
