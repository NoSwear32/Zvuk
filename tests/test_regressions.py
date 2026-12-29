"""One test per server bug that was found, so none of them comes back."""
from __future__ import annotations

import io
import threading
import unittest
import zipfile
from unittest import mock

from fastapi.testclient import TestClient

from tests import fixtures
from tests.test_zvuk import WEB, Base
from zvuk import covers, db
from zvuk.scanner import scanner


class PlaylistIndexTests(Base):
    def setUp(self):
        super().setUp()
        self.songs = self.sub("search3", query="", songCount=50)["searchResult3"]["song"][:4]
        ids = [s["id"] for s in self.songs]
        self.pl = self.sub("createPlaylist", name="p", songId=ids)["playlist"]["id"]
        (self.music / self.songs[0]["path"]).unlink()  # gone from disk, still a row in the playlist
        scanner.run()

    def entries(self):
        return [e["id"] for e in self.sub("getPlaylist", id=self.pl)["playlist"]["entry"]]

    def test_remove_by_index_counts_only_the_songs_shown(self):
        shown = self.entries()
        self.sub("updatePlaylist", playlistId=self.pl, songIndexToRemove=1)
        self.assertEqual(self.entries(), [shown[0], shown[2]])

    def test_remove_first_and_last_shown(self):
        shown = self.entries()
        self.sub("updatePlaylist", playlistId=self.pl, songIndexToRemove=[0, 2])
        self.assertEqual(self.entries(), [shown[1]])


class CoverRaceTests(Base):
    def test_two_requests_for_the_same_new_cover_both_get_it(self):
        album = self.sub("search3", query="hotel")["searchResult3"]["album"][0]["id"]
        both_written = threading.Barrier(2, timeout=10)
        real_replace = covers.os.replace
        results = []

        def replace(src, dst):
            both_written.wait()
            real_replace(src, dst)

        def fetch():
            results.append(covers.get(album, 90))

        with mock.patch.object(covers.os, "replace", replace):
            threads = [threading.Thread(target=fetch) for _ in range(2)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual([r is not None for r in results], [True, True])
        self.assertEqual(list(self.tmp.rglob("*.tmp")), [])


class PrivatePlaylistCoverTests(Base):
    def test_cover_of_a_private_playlist_is_only_for_its_owner(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]["id"]
        pl = self.sub("createPlaylist", name="secret", songId=song)["playlist"]["id"]
        self.make_user("ana")
        query = {"u": "ana", "p": "password1", "id": f"pl-{pl}", "f": "json"}
        r = self.client.get("/rest/getCoverArt", params=query)
        self.assertEqual(r.json()["subsonic-response"]["error"]["code"], 70)
        self.sub("updatePlaylist", playlistId=pl, public="true")
        r = self.client.get("/rest/getCoverArt", params=query)
        self.assertEqual(r.headers["content-type"], "image/jpeg")


class FavoritesCountTests(Base):
    def test_home_page_does_not_count_songs_that_are_gone(self):
        song = self.sub("search3", query="loose")["searchResult3"]["song"][0]
        self.sub("star", id=song["id"])
        (self.music / song["path"]).unlink()
        scanner.run()
        self.login()
        self.assertEqual(self.client.get("/api/dashboard").json()["favorites"], 0)


class LyricsTests(Base):
    def lyrics(self, text):
        fixtures.make_mp3(self.music / "L" / "l.mp3", title="Lyr", artist="L", lyrics=text)
        scanner.run(full=True)
        song = self.sub("search3", query="lyr")["searchResult3"]["song"][0]["id"]
        return self.sub("getLyricsBySongId", id=song)["lyricsList"]["structuredLyrics"][0]

    def test_a_blank_line_keeps_synced_lyrics_synced(self):
        got = self.lyrics("[ar:L]\n[00:01.00]one\n\n[00:02.00]two\n")
        self.assertTrue(got["synced"])
        self.assertEqual([ln["value"] for ln in got["line"]], ["one", "two"])

    def test_a_line_with_two_times_is_sung_twice(self):
        got = self.lyrics("[00:01.00][00:05.00]chorus\n[00:03.00]verse")
        self.assertEqual([(ln["start"], ln["value"]) for ln in got["line"]],
                         [(1000, "chorus"), (3000, "verse"), (5000, "chorus")])

    def test_plain_lyrics_keep_their_blank_lines(self):
        got = self.lyrics("one\n\ntwo")
        self.assertFalse(got["synced"])
        self.assertEqual([ln["value"] for ln in got["line"]], ["one", "", "two"])


class BadInputTests(Base):
    def test_damaged_zip_is_reported_not_a_crash(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("a.mp3", fixtures.MP3_FRAME * 50)
        data = bytearray(buf.getvalue())
        start = 30 + len("a.mp3")
        data[start:start + 12] = b"\xff" * 12
        self.login()
        r = TestClient(self.app, raise_server_exceptions=False, cookies=self.client.cookies).put(
            "/api/uploads", params={"name": "x.zip"}, content=bytes(data), headers=WEB)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["uploads"], [])
        self.assertEqual(len(r.json()["errors"]), 1)
        self.assertEqual(list((self.tmp / "data" / "uploads" / "tmp").iterdir()), [])

    def test_absurd_number_tags_do_not_stop_the_scan(self):
        fixtures.make_mp3(self.music / "Big" / "1.mp3", title="Huge", artist="B", year="9" * 30, track="9" * 30)
        scanner.run()
        song = self.sub("search3", query="huge")["searchResult3"]["song"][0]
        self.assertIsNone(song.get("year"))
        self.assertIsNone(song.get("track"))

    def test_nonsense_play_times_do_not_break_history(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]["id"]
        for stamp in ("-100000000000000000000", "-5000", "99999999999999999999", "abc", "inf"):
            self.sub("scrobble", id=song, time=stamp)
        self.login()
        r = self.client.get("/api/history")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(len(r.json()), 5)

    def test_tags_that_are_not_an_object_are_refused(self):
        song = self.sub("search3", query="ruza")["searchResult3"]["song"][0]["id"]
        self.login()
        client = TestClient(self.app, raise_server_exceptions=False, cookies=self.client.cookies)
        up = client.put("/api/uploads", params={"name": "u.mp3"}, content=fixtures.MP3_FRAME * 50,
                        headers=WEB).json()["uploads"][0]
        for method, url in (("patch", f"/api/tracks/{song}"), ("patch", f"/api/uploads/{up['id']}"),
                            ("post", f"/api/uploads/{up['id']}/approve")):
            for tags in ("text", [1, 2], 5):
                r = client.request(method, url, json={"tags": tags}, headers=WEB)
                self.assertEqual(r.status_code, 400, (url, tags, r.text))
        self.assertEqual(client.get("/api/uploads").json()[0]["tags"], up["tags"])


class BusyDatabaseTests(Base):
    """A writer holding the database (a long scan) must not freeze the whole server."""

    def test_suggestions_use_a_worker_thread(self):
        loop_threads = []

        @self.app.get("/_loop_thread")
        async def loop_thread():
            loop_threads.append(threading.current_thread().name)

        self.login()
        with self.client as client:
            client.get("/_loop_thread")
            seen = []
            real = db.get

            def get():
                seen.append(threading.current_thread().name)
                return real()

            with mock.patch.object(db, "get", get):
                made = client.post("/api/suggestions", json={"title": "t"}, headers=WEB).json()
                client.patch(f"/api/suggestions/{made['id']}", json={"status": "checking"}, headers=WEB)
        self.assertTrue(seen)
        self.assertNotIn(loop_threads[0], seen)


class ImpossibleValueTests(Base):
    """Numbers too big for the database and broken text get "bad request", not a server error."""

    def test_huge_numbers(self):
        self.login()
        big = 10 ** 23
        for method, url in (("GET", f"/api/songs?offset={big}"), ("GET", f"/api/history?offset={big}"),
                            ("DELETE", f"/api/users/{big}"), ("DELETE", f"/api/invites/{big}"),
                            ("DELETE", f"/api/suggestions/{big}")):
            r = self.client.request(method, url, headers=WEB)
            self.assertEqual(r.status_code, 400, (method, url))

    def test_broken_text(self):
        self.login()
        for url, body in (("/api/login", b'{"username": "a", "password": "\\ud800"}'),
                          ("/api/invites", b'{"name": "\\ud800"}'),
                          ("/api/suggestions", b'{"title": "\\ud800"}'),
                          ("/api/uploads/check", b'{"title": "\\ud800"}')):
            r = self.client.post(url, content=body, headers=WEB)
            self.assertIn(r.status_code, (200, 400, 401), url)


    def test_huge_numbers_in_apps(self):
        big = str(10 ** 23)
        for method, params in (("getAlbumList2", {"type": "newest", "offset": big}), ("search3", {"query": "a", "songOffset": big}),
                               ("getSongsByGenre", {"genre": "Pop", "offset": big}), ("getRandomSongs", {"fromYear": "-" + big}),
                               ("savePlayQueue", {"position": big})):
            self.assertEqual(self.sub(method, **params)["status"], "ok", method)
        for method, params in (("updatePlaylist", {"playlistId": big}), ("createPlaylist", {"playlistId": big})):
            self.assertEqual(self.sub(method, expect_ok=False, **params)["error"]["code"], 70, method)
        pl = self.sub("createPlaylist", name="p")["playlist"]["id"]
        self.sub("updatePlaylist", playlistId=pl, songIndexToRemove=["\u00b2", "9" * 5000])

    def test_broken_text_in_tags_cannot_break_the_review_page(self):
        self.login()
        data = fixtures.MP3_FRAME * 40
        up = self.client.put("/api/uploads", params={"name": "a.mp3"}, content=data, headers=WEB).json()["uploads"][0]
        body = b'{"tags": {"title": "x\\ud800y", "artist": "A", "album": "B"}}'
        self.client.patch(f"/api/uploads/{up['id']}", content=body, headers=WEB)
        listing = self.client.get("/api/uploads", params={"scope": "pending"})
        self.assertEqual(listing.status_code, 200)
        self.assertEqual(listing.json()[0]["tags"]["title"], "x?y")

    def test_a_rejection_that_cannot_be_saved_keeps_the_file(self):
        self.login()
        up = self.client.put("/api/uploads", params={"name": "a.mp3"}, content=fixtures.MP3_FRAME * 40,
                             headers=WEB).json()["uploads"][0]
        url = f"/api/uploads/{up['id']}"
        r = self.client.post(f"{url}/reject", content=b'{"note": "\\ud800"}', headers=WEB)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.client.get(f"{url}/audio").status_code, 200)


if __name__ == "__main__":
    unittest.main()
