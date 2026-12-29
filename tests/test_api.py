"""The Subsonic API as apps use it, the scanner when files change, and the edges of uploading."""
from __future__ import annotations

import io
import json
import os
import shutil
import unittest
import xml.etree.ElementTree as ET
import zipfile

from fastapi.testclient import TestClient

from tests import fixtures
from tests.test_zvuk import ADMIN_PW, NS, WEB, Base
from zvuk import db
from zvuk.scanner import scanner
from zvuk.subsonic import METHODS


class SubsonicTests(Base):
    def one(self, query):
        return self.sub("search3", query=query)["searchResult3"]["song"][0]

    def raw(self, method, **params):
        return self.client.get(f"/rest/{method}", params={"u": "admin", "p": ADMIN_PW, **params})

    def test_every_method_answers_junk_politely(self):
        junk = {"id": "nope", "query": "%_", "size": "1", "type": "newest", "genre": "x", "artist": "x",
                "playlistId": "999", "username": "ghost", "name": "x"}
        for name in sorted(METHODS):
            for fmt in ("json", "xml"):
                with self.subTest(method=name, fmt=fmt):
                    r = self.raw(name, f=fmt, **junk)
                    self.assertEqual(r.status_code, 200)
                    self.assertNotIn("Internal server error", r.text)

    def test_every_method_answers_with_no_parameters(self):
        for name in sorted(METHODS):
            with self.subTest(method=name):
                r = self.raw(name, f="json")
                self.assertNotIn("Internal server error", r.text)

    def test_huge_and_bad_numbers(self):
        for params in ({"size": "99999999999999999999", "type": "newest"}, {"offset": "-5", "type": "newest"}):
            self.assertEqual(self.sub("getAlbumList2", **params)["status"], "ok")
        self.assertEqual(self.sub("getAlbumList2", type="newest", size="x", expect_ok=False)["error"]["code"], 0)

    def test_view_suffix_and_unknown_method(self):
        self.assertEqual(self.sub("ping.view")["status"], "ok")
        body = self.sub("makeCoffee", expect_ok=False)
        self.assertIn("Not implemented", body["error"]["message"])

    def test_jsonp_only_with_a_safe_callback(self):
        r = self.raw("ping", f="jsonp", callback="cb.x")
        self.assertTrue(r.text.startswith("cb.x("))
        r = self.raw("ping", f="jsonp", callback="alert(1)//")
        self.assertEqual(r.headers["content-type"], "application/json")

    def test_xml_escapes_odd_names(self):
        fixtures.make_mp3(self.music / "X" / "x.mp3", title='<a & "b">', artist="R&B", album="x\x01y")
        scanner.run()
        root = ET.fromstring(self.raw("search3", query="r&b").content)
        song = root.find(f"{NS}searchResult3").find(f"{NS}song")
        self.assertEqual((song.get("title"), song.get("artist"), song.get("album")), ('<a & "b">', "R&B", "xy"))

    def test_form_post_and_its_limit(self):
        r = self.client.post("/rest/ping", data={"u": "admin", "p": ADMIN_PW, "f": "json"})
        self.assertEqual(r.json()["subsonic-response"]["status"], "ok")
        r = self.client.post("/rest/ping", content=b"a=" + b"x" * (2 * 1024 * 1024 + 1),
                             headers={"content-type": "application/x-www-form-urlencoded"})
        self.assertIn("too large", r.text)

    def test_extensions_folders_and_license(self):
        self.assertTrue(self.sub("getLicense")["license"]["valid"])
        self.assertEqual(self.sub("getMusicFolders")["musicFolders"]["musicFolder"][0]["id"], 1)
        names = {e["name"] for e in self.sub("getOpenSubsonicExtensions")["openSubsonicExtensions"]}
        self.assertEqual(names, {"formPost", "songLyrics", "transcodeOffset"})

    def test_indexes_not_changed_since(self):
        last = self.sub("getIndexes")["indexes"]["lastModified"]
        self.assertNotIn("index", self.sub("getIndexes", ifModifiedSince=last)["indexes"])

    def test_music_directory_of_artist_and_album(self):
        song = self.one("ruza")
        artist = self.sub("getMusicDirectory", id=song["artistId"])["directory"]
        self.assertTrue(artist["child"][0]["isDir"])
        album = self.sub("getMusicDirectory", id=song["albumId"])["directory"]
        self.assertEqual(len(album["child"]), 2)
        for bad in ("al-x", "ar-x", "dir-x", "x"):
            self.assertEqual(self.sub("getMusicDirectory", id=bad, expect_ok=False)["error"]["code"], 70, bad)

    def test_missing_items_are_code_70(self):
        for method in ("getArtist", "getAlbum", "getSong", "getLyricsBySongId", "getPlaylist", "getCoverArt",
                       "stream", "download", "getAvatar"):
            with self.subTest(method=method):
                self.assertEqual(self.sub(method, id="nope", expect_ok=False)["error"]["code"], 70)

    def test_artist_info_and_similar_songs(self):
        song = self.one("ruza")
        for method in ("getArtistInfo", "getArtistInfo2"):
            self.sub(method, id=song["artistId"])
        for method, key in (("getSimilarSongs", "similarSongs"), ("getSimilarSongs2", "similarSongs2")):
            for item in (song["id"], song["albumId"], song["artistId"]):
                got = self.sub(method, id=item, count=2)[key]["song"]
                self.assertLessEqual(len(got), 2)
                self.assertTrue(got)
        loose = self.one("loose")
        self.assertTrue(self.sub("getSimilarSongs", id=loose["id"])["similarSongs"]["song"])
        self.assertEqual(self.sub("getAlbumInfo2", id=song["albumId"])["albumInfo"]["notes"], "")

    def test_random_songs_filters(self):
        def titles(**p):
            return sorted(s["title"] for s in self.sub("getRandomSongs", size=50, **p)["randomSongs"]["song"])
        self.assertEqual(titles(genre="rock"), ["Closing", "Opening"])
        self.assertEqual(titles(fromYear=2000), ["Ruža", "Ćevapi"])
        self.assertEqual(titles(fromYear=1, toYear=1999), ["Closing", "Opening"])

    def test_album_list_types(self):
        for kind in ("highest", "frequent", "recent", "starred"):
            self.assertEqual(self.sub("getAlbumList2", type=kind)["albumList2"]["album"], [], kind)
        self.assertTrue(self.sub("getAlbumList", type="newest")["albumList"]["album"][0]["isDir"])
        self.assertEqual(self.sub("getAlbumList2", type="nope", expect_ok=False)["error"]["code"], 0)
        page = self.sub("getAlbumList2", type="alphabeticalByName", size=2, offset=2)["albumList2"]["album"]
        self.assertEqual(len(page), 2)

    def test_search_paging_counts_and_quotes(self):
        res = self.sub("search3", query='""', songCount=2, songOffset=4, artistCount=0, albumCount=1)["searchResult3"]
        self.assertEqual((len(res["song"]), len(res["album"]), "artist" in res), (2, 1, False))
        self.assertTrue(self.sub("search2", query="ruza")["searchResult2"]["song"])
        self.assertEqual(self.sub("search3", query="%")["searchResult3"]["song"], [])

    def test_lyrics_lookup_by_name(self):
        self.assertIn("Prvi", self.sub("getLyrics", title="cevapi")["lyrics"]["value"])
        for params in ({"title": "nothing"}, {"artist": "x", "title": "cevapi"}, {}):
            self.assertEqual(self.sub("getLyrics", **params)["lyrics"], {}, params)
        song = self.one("ruza")
        self.assertEqual(self.sub("getLyricsBySongId", id=song["id"])["lyricsList"]["structuredLyrics"], [])

    def test_now_playing_expires(self):
        from zvuk.subsonic import NOW_PLAYING
        self.sub("scrobble", id=self.one("ruza")["id"], submission="false", c="Phone")
        entry = self.sub("getNowPlaying")["nowPlaying"]["entry"][0]
        self.assertEqual((entry["playerName"], entry["minutesAgo"]), ("test", 0))
        for value in NOW_PLAYING.values():
            value["time"] -= 3600
        self.assertEqual(self.sub("getNowPlaying")["nowPlaying"]["entry"], [])

    def test_star_and_rating_validation(self):
        for method in ("star", "unstar", "scrobble"):
            self.assertEqual(self.sub(method, expect_ok=False)["error"]["code"], 10, method)
        song = self.one("ruza")["id"]
        for rating in (-1, 6):
            self.sub("setRating", id=song, rating=rating, expect_ok=False)
        self.sub("setRating", id=song, rating=5)
        self.assertEqual(self.sub("getSong", id=song)["song"]["userRating"], 5)
        self.sub("setRating", id=song, rating=0)
        self.assertNotIn("userRating", self.sub("getSong", id=song)["song"])

    def test_scrobble_time_is_kept_and_never_in_the_future(self):
        song = self.one("ruza")["id"]
        self.sub("scrobble", id=song, time=86_400_000)
        self.sub("scrobble", id=song, time=99_999_999_999_000)
        self.sub("scrobble", id="tr-gone")
        times = [r[0] for r in db.get().execute("SELECT played_at FROM plays ORDER BY played_at")]
        self.assertEqual(times[0], 86400)
        self.assertEqual(len(times), 2)
        self.assertLess(times[1], 4_000_000_000)

    def test_playlist_edits(self):
        a, b = self.one("ruza")["id"], self.one("cevapi")["id"]
        pl = self.sub("createPlaylist", name="x" * 500, songId=[a, "tr-gone", b, a])["playlist"]
        self.assertEqual((len(pl["name"]), pl["songCount"]), (200, 3))
        self.sub("updatePlaylist", playlistId=pl["id"], name="   ", comment="c" * 2000, songIndexToRemove=["9", "x"])
        got = self.sub("getPlaylist", id=pl["id"])["playlist"]
        self.assertEqual((len(got["name"]), len(got["comment"]), got["songCount"]), (200, 1000, 3))
        self.sub("createPlaylist", playlistId=pl["id"], name="new")
        self.assertEqual(self.sub("getPlaylist", id=pl["id"])["playlist"]["songCount"], 0)
        self.assertEqual(self.sub("createPlaylist", expect_ok=False)["error"]["code"], 10)

    def test_play_queue_is_capped_and_cleared(self):
        song = self.one("ruza")["id"]
        self.client.post("/rest/savePlayQueue", data={"u": "admin", "p": ADMIN_PW, "id": [song] * 6000})
        self.assertEqual(len(self.sub("getPlayQueue")["playQueue"]["entry"]), 5000)
        self.sub("savePlayQueue")
        self.assertEqual(self.sub("getPlayQueue")["playQueue"], {})

    def test_cover_sizes_and_sources(self):
        from io import BytesIO
        from PIL import Image
        song = self.one("ruza")
        for item in (song["id"], song["albumId"], song["artistId"]):
            r = self.raw("getCoverArt", id=item, size=40)
            self.assertEqual(Image.open(BytesIO(r.content)).size, (40, 40), item)
        folders = self.sub("getIndexes")["indexes"]["index"]
        for index in folders:
            for folder in index["artist"]:
                if folder["name"] != "Mix":  # no picture anywhere inside
                    self.assertEqual(self.raw("getCoverArt", id=folder["id"]).headers["content-type"], "image/jpeg")
        closing = self.one("closing")
        self.assertEqual(self.raw("getCoverArt", id=closing["id"]).headers["content-type"], "image/jpeg")

    def test_a_song_outside_the_music_folder_is_never_sent(self):
        song = self.one("ruza")["id"]
        secret = self.tmp / "secret.mp3"
        secret.write_bytes(b"secret")
        db.get().execute("UPDATE tracks SET path='../secret.mp3' WHERE id=?", (song,))
        self.assertEqual(self.sub("stream", id=song, expect_ok=False)["error"]["code"], 70)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_each_conversion_format(self):
        fixtures.make_wav(self.music / "Tone" / "tone.wav", 2)
        scanner.run()
        song = self.one("tone")["id"]
        for fmt, ctype in (("mp3", "audio/mpeg"), ("opus", "audio/ogg"), ("ogg", "audio/ogg"), ("aac", "audio/aac")):
            r = self.raw("stream", id=song, format=fmt)
            self.assertEqual((r.status_code, r.headers["content-type"]), (200, ctype), fmt)
            self.assertGreater(len(r.content), 1000, fmt)
            for kbps in (32, 64, 320):  # mono, low-rate source: the encoders are picky about it
                r = self.raw("stream", id=song, format=fmt, maxBitRate=kbps)
                self.assertGreater(len(r.content), 500, (fmt, kbps))


class ScannerTests(Base):
    def titles(self):
        return sorted(s["title"] for s in self.sub("search3", query="", songCount=100)["searchResult3"]["song"])

    def test_nothing_changed(self):
        summary = scanner.run()
        self.assertEqual((summary["added"], summary["updated"], summary["removed"]), (0, 0, 0))

    def test_added_changed_and_removed_files(self):
        path = fixtures.make_mp3(self.music / "N" / "n.mp3", title="New", artist="N")
        self.assertEqual(scanner.run()["added"], 1)
        fixtures.make_mp3(path, title="Renamed", artist="N", seconds=4)
        self.assertEqual(scanner.run()["updated"], 1)
        self.assertIn("Renamed", self.titles())
        path.unlink()
        self.assertEqual(scanner.run()["removed"], 1)
        self.assertNotIn("Renamed", self.titles())
        self.assertEqual(self.sub("search3", query="n", artistCount=50)["searchResult3"]["artist"][0]["name"] == "N",
                         False)

    def test_hidden_system_and_linked_files_are_skipped(self):
        for folder in (".hidden", "@eaDir", "#recycle"):
            fixtures.make_mp3(self.music / folder / "a.mp3", title="Hidden", artist="H")
        fixtures.make_mp3(self.music / "._dot.mp3", title="Hidden", artist="H")
        outside = fixtures.make_mp3(self.tmp / "outside" / "o.mp3", title="Outside", artist="H")
        os.symlink(outside, self.music / "link.mp3")
        os.symlink(outside.parent, self.music / "linked-folder")
        (self.music / "notes.txt").write_text("x")
        self.assertEqual(scanner.run()["added"], 0)

    def test_an_unreadable_file_is_listed_by_its_name(self):
        (self.music / "07 - Broken.mp3").write_bytes(b"garbage")
        self.assertEqual(scanner.run()["unreadable"], 1)
        self.assertIn("Broken", self.titles())

    def test_a_missing_music_folder_keeps_the_library(self):
        before = self.titles()
        shutil.rmtree(self.music)
        with self.assertRaises(RuntimeError):
            scanner.run()
        self.assertIn("does not exist", scanner.last_error)
        self.assertEqual(self.titles(), before)

    def test_a_new_cover_file_is_picked_up(self):
        album = self.sub("search3", query="summer")["searchResult3"]["album"][0]
        self.assertNotIn("coverArt", album)
        (self.music / "Mix" / "folder.jpg").write_bytes(fixtures.jpeg())
        scanner.run()
        self.assertIn("coverArt", self.sub("search3", query="summer")["searchResult3"]["album"][0])
        (self.music / "Mix" / "folder.jpg").unlink()
        scanner.run()
        self.assertNotIn("coverArt", self.sub("search3", query="summer")["searchResult3"]["album"][0])

    def test_album_facts_come_from_its_songs(self):
        for i, (year, genre) in enumerate(((2000, "Ska"), (2001, "Ska"), (1999, "Dub")), 1):
            fixtures.make_mp3(self.music / "F" / f"{i}.mp3", title=f"f{i}", artist="F", album="Facts", year=year,
                              genre=genre)
        scanner.run()
        album = self.sub("search3", query="facts")["searchResult3"]["album"][0]
        self.assertEqual((album["songCount"], album["year"], album["genre"]), (3, 2001, "Ska"))

    def test_the_library_page_numbers(self):
        self.login()
        data = self.client.get("/api/library").json()
        self.assertEqual((data["tracks"], data["albums"], data["genres"]), (6, 4, 4))
        self.assertGreater(data["size"], 0)
        self.assertEqual(self.client.post("/api/library/scan", json={"full": True}, headers=WEB).status_code, 200)
        self.assertTrue(scanner._full_requested)
        scanner._full_requested = False
        scanner._wake.clear()


class UploadEdgeTests(Base):
    def setUp(self):
        super().setUp()
        self.login()

    def put(self, name, data, **params):
        return self.client.put("/api/uploads", params={"name": name, **params}, content=data, headers=WEB)

    def mp3(self, **tags):
        return fixtures.make_mp3(self.tmp / "src" / "s.mp3", **tags).read_bytes()

    def zipped(self, files, compression=zipfile.ZIP_STORED):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression) as z:
            for name, data in files:
                z.writestr(name, data)
        return buf.getvalue()

    def pending_files(self):
        return list((self.tmp / "data" / "uploads" / "pending").iterdir())

    def test_empty_file(self):
        self.assertEqual(self.put("a.mp3", b"").status_code, 400)

    def test_not_a_zip(self):
        self.assertEqual(self.put("a.zip", b"nope").status_code, 400)

    def test_zip_with_nothing_to_add(self):
        r = self.put("a.zip", self.zipped([("cover.jpg", fixtures.jpeg()), ("__MACOSX/x.mp3", b"x")])).json()
        self.assertEqual(r["uploads"], [])
        self.assertIn("no audio files", r["errors"][0])

    def test_zip_skips_bad_members_and_keeps_good_ones(self):
        data = self.zipped([("good.mp3", self.mp3(title="G")), ("bad.mp3", b"junk"),
                            ("big.mp3", b"\0" * (1024 * 1024 + 1))], zipfile.ZIP_DEFLATED)
        r = self.put("a.zip", data).json()
        self.assertEqual(([u["originalName"] for u in r["uploads"]], len(r["errors"])), (["good.mp3"], 2))
        self.assertEqual(len(self.pending_files()), 1)

    def test_zip_with_too_many_files(self):
        r = self.put("a.zip", self.zipped([(f"{i}.txt", b"") for i in range(2001)]))
        self.assertEqual(r.status_code, 400)

    def test_review_queue_quota(self):
        db.get().execute("INSERT INTO uploads(id,user_id,username,batch_id,original_name,stored_name,size,suffix,tags,"
                         "created_at) VALUES ('q',1,'admin','b','o','s',?, 'mp3','{}',1)", (1024 ** 3,))
        self.assertEqual(self.put("a.mp3", self.mp3()).status_code, 413)

    def test_batches_are_kept_together(self):
        a = self.put("a.mp3", self.mp3(), batch="same").json()["uploads"][0]
        b = self.put("b.mp3", self.mp3(), batch="x" * 200).json()["uploads"][0]
        self.assertEqual((a["batch"], len(b["batch"])), ("same", 64))

    def test_a_reviewed_upload_cannot_be_reviewed_again(self):
        up = self.put("a.mp3", self.mp3(title="T", artist="A", album="B")).json()["uploads"][0]
        url = f"/api/uploads/{up['id']}"
        self.assertEqual(self.client.post(f"{url}/approve", json={}, headers=WEB).status_code, 200)
        for method, path, body in (("POST", "/approve", {}), ("POST", "/reject", {}), ("PATCH", "", {"tags": {}}),
                                   ("DELETE", "", None), ("POST", "/stage", {"stage": "working"})):
            r = self.client.request(method, url + path, json=body, headers=WEB)
            self.assertEqual(r.status_code, 409, (method, path))
        self.assertEqual(self.client.get(f"{url}/audio").status_code, 404)

    def test_unknown_upload(self):
        for method, path in (("POST", "/api/uploads/x/approve"), ("POST", "/api/uploads/x/reject")):
            self.assertEqual(self.client.request(method, path, json={}, headers=WEB).status_code, 404)

    def test_missing_file_and_missing_music_folder(self):
        up = self.put("a.mp3", self.mp3(title="T", artist="A", album="B")).json()["uploads"][0]
        url = f"/api/uploads/{up['id']}/approve"
        shutil.rmtree(self.music)
        self.assertEqual(self.client.post(url, json={}, headers=WEB).status_code, 500)
        self.music.mkdir()
        self.pending_files()[0].unlink()
        self.assertEqual(self.client.post(url, json={}, headers=WEB).status_code, 410)

    def test_bad_cover_image(self):
        up = self.put("a.mp3", self.mp3()).json()["uploads"][0]
        r = self.client.put(f"/api/uploads/{up['id']}/cover", content=b"not an image", headers=WEB)
        self.assertEqual(r.status_code, 400)

    def test_approval_never_overwrites(self):
        finals = []
        for _ in range(3):
            up = self.put("a.mp3", self.mp3(title="T", artist="A", album="B")).json()["uploads"][0]
            finals.append(self.client.post(f"/api/uploads/{up['id']}/approve", json={}, headers=WEB).json()["finalPath"])
        self.assertEqual(finals, ["A/B/T.mp3", "A/B/T (2).mp3", "A/B/T (3).mp3"])

    def test_history_of_reviews(self):
        up = self.put("a.mp3", self.mp3()).json()["uploads"][0]
        self.client.post(f"/api/uploads/{up['id']}/reject", json={"note": "n" * 900}, headers=WEB)
        done = self.client.get("/api/uploads", params={"scope": "done"}).json()
        self.assertEqual((done[0]["state"], len(done[0]["note"])), ("rejected", 500))
        self.assertEqual(self.client.get("/api/uploads", params={"scope": "all"}).status_code, 400)

    def test_deleting_a_user_keeps_their_uploads(self):
        self.make_user("ana", canUpload=True)
        ana = TestClient(self.app)
        self.addCleanup(ana.close)
        self.login(ana, "ana", "password1")
        up = ana.put("/api/uploads", params={"name": "a.mp3"}, content=self.mp3(title="T", artist="A", album="B"),
                     headers=WEB).json()["uploads"][0]
        uid = ana.get("/api/me").json()["id"]
        self.client.delete(f"/api/users/{uid}", headers=WEB)
        r = self.client.post(f"/api/uploads/{up['id']}/approve", json={}, headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)


if __name__ == "__main__":
    unittest.main()
