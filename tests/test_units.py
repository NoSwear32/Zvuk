"""The small pure functions: names, numbers, paths, tags, conversion choice, rate limits and lyrics."""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests import fixtures
from zvuk import auth, config, library, media, scanner, tags, uploads, util
from zvuk.subsonic import _structured
from zvuk.webapi import _clean_url


class TextTests(unittest.TestCase):
    def test_norm_drops_accents_and_case(self):
        for text, want in (("Đorđe Čolić", "dorde colic"), ("  Straße  ", "strasse"), ("Björk", "bjork"),
                           ("Æsir Øl Łódź Œuvre", "aesir ol lodz oeuvre"), (None, ""), ("ŽŠĆČ", "zscc")):
            self.assertEqual(util.norm(text), want, text)

    def test_sort_name_skips_a_leading_article(self):
        for text, want in (("The Band", "band"), ("A Ha", "ha"), ("Los Lobos", "lobos"), ("The", "the"),
                           ("Theory", "theory")):
            self.assertEqual(util.sort_name(text), want, text)

    def test_index_letter(self):
        for text, want in (("The Band", "B"), ("Čola", "C"), ("2Pac", "#"), ("", "#"), ("Жельо", "#")):
            self.assertEqual(util.index_letter(text), want, text)

    def test_ids_are_stable_and_prefixed(self):
        self.assertEqual(util.make_id("tr", "a/b.mp3"), util.make_id("tr", "a/b.mp3"))
        self.assertNotEqual(util.make_id("tr", "a"), util.make_id("tr", "b"))
        self.assertRegex(util.make_id("al", "x\udcff"), r"^al-[0-9a-f]{16}$")

    def test_to_int(self):
        for value, want in (("3/12", 3), ("2019-05-01", 2019), (" 7", 7), ("x", 0), ("", 0), (None, 0), (True, 1),
                            (12, 12), ("9" * 30, 0), (10**30, 0)):
            self.assertEqual(util.to_int(value), want, value)

    def test_parse_bool(self):
        for value in ("1", "true", "YES", "on", True, 1):
            self.assertTrue(util.parse_bool(value), value)
        for value in ("0", "false", "no", "off", False, 0, "maybe"):
            self.assertFalse(util.parse_bool(value), value)
        self.assertTrue(util.parse_bool(None, True))
        self.assertTrue(util.parse_bool("", True))

    def test_iso(self):
        self.assertIsNone(util.iso(None))
        self.assertIsNone(util.iso(0))
        self.assertEqual(util.iso(86400), "1970-01-02T00:00:00.000Z")


class PathTests(unittest.TestCase):
    def test_safe_component_cannot_leave_the_folder(self):
        for text in ("..", ".", "../..", "/", "\\", "   ", ""):
            out = util.safe_component(text, "Fallback")
            self.assertNotIn("/", out)
            self.assertNotIn("\\", out)
            self.assertNotIn(out, ("", ".", ".."), text)

    def test_safe_component_replaces_characters_and_trims(self):
        self.assertEqual(util.safe_component('AC/DC: "Live"?', "x"), "AC_DC_ _Live__")
        self.assertEqual(util.safe_component(" a \t b ", "x"), "a _ b")

    def test_safe_component_limits_bytes_without_breaking_letters(self):
        out = util.safe_component("č" * 200, "x", 11)
        self.assertLessEqual(len(out.encode()), 11)
        self.assertEqual(out, "č" * 5)

    def test_target_path(self):
        self.assertEqual(uploads.target_path({"artist": "A", "album": "B", "title": "C"}, "mp3"), "A/B/C.mp3")
        self.assertEqual(uploads.target_path({}, "flac"), "Unknown Artist/Unknown Album/Untitled.flac")
        self.assertEqual(uploads.target_path({"artist": "../..", "album": "..", "title": "x"}, "mp3").count("/"), 2)
        self.assertNotIn("..", uploads.target_path({"artist": "..", "album": "..", "title": ".."}, "mp3").split("/"))

    def test_check_name(self):
        self.assertEqual(uploads.check_name("../../a.MP3"), "a.MP3")
        self.assertEqual(uploads.check_name("C:\\music\\b.flac"), "b.flac")
        for bad in ("", "a.exe", "noextension", "x.mp3.sh", "/"):
            with self.assertRaises(uploads.UploadError, msg=bad):
                uploads.check_name(bad)
        self.assertEqual(len(uploads.check_name("a" * 400 + ".mp3")), 255)

    def test_clean_tags(self):
        out = uploads.clean_tags({"title": "  T  ", "track": "4/10", "year": "abc", "artist": None, "genre": "g" * 400})
        self.assertEqual((out["title"], out["track"], out["year"], out["artist"]), ("T", 4, "", ""))
        self.assertEqual(len(out["genre"]), 300)
        self.assertEqual(set(out), set(tags.TAG_FIELDS))


class NameGuessTests(unittest.TestCase):
    def test_junk_is_stripped(self):
        for raw, want in (("Song (Lyrics)", "Song"), ("Song [HD]", "Song"), ("Song (Audio)", "Song"),
                          ("Song_name", "Song name"), ("Song.mp3", "Song"), ("Song 320kbps", "Song"),
                          ("Song - www.site.com", "Song"), ("Song (Remix)", "Song (Remix)")):
            self.assertEqual(uploads._strip_junk(raw), want, raw)

    def test_clean_title_drops_the_repeated_artist(self):
        self.assertEqual(uploads.clean_title("Queen - Radio", "Queen"), "Radio")
        self.assertEqual(uploads.clean_title("Radio - Queen", "Queen"), "Radio")
        self.assertEqual(uploads.clean_title("02. Queen - Radio", "Queen"), "Radio")
        self.assertEqual(uploads.clean_title("Queen", "Queen"), "Queen")
        self.assertEqual(uploads.clean_title("(Lyrics)"), "(Lyrics)")  # never empty

    def test_guess_from_name_edges(self):
        g = uploads.guess_from_name
        self.assertEqual(g(""), {})
        self.assertEqual(g("Title"), {"title": "Title"})
        self.assertEqual(g("05 Title")["track"], 5)
        self.assertEqual(g("Artist \u2014 Title"), {"artist": "Artist", "title": "Title"})
        self.assertEqual(g("A - 02 - B"), {"artist": "A", "track": 2, "title": "B"})


class SearchTermTests(unittest.TestCase):
    def test_like_terms_escapes_wildcards(self):
        sql, params = library.like_terms("t.search", "100% _x\\")
        self.assertEqual(params, ["%100\\%%", "%\\_x\\\\%"])
        self.assertEqual(sql.count("LIKE"), 2)

    def test_like_terms_empty_and_capped(self):
        self.assertEqual(library.like_terms("c", '  ""  '), ("1", []))
        self.assertEqual(len(library.like_terms("c", "a " * 50)[1]), 10)


class MediaPlanTests(unittest.TestCase):
    def test_every_format(self):
        cases = [(("raw", 0, "mp3", 320), None), (("", 0, "flac", 900), None), (("aac", 0, "flac", 900), ("aac", 192)),
                 (("ogg", 999, "flac", 900), ("ogg", 320)), (("opus", 0, "opus", 128), None),
                 (("mp3", 8, "flac", 900), ("mp3", 32)), (("ogg", 32, "flac", 900), ("ogg", 48)), (("unknown", 0, "flac", 900), None),
                 (("", 5000, "flac", 9000), ("mp3", 320)), (("MP3", 128, "mp3", 0), ("mp3", 128))]
        for args, want in cases:
            self.assertEqual(media.plan(*args), want, args)


class RateLimitTests(unittest.TestCase):
    def test_blocks_after_the_limit_and_resets(self):
        limiter = auth.RateLimiter(3, 60)
        for _ in range(2):
            limiter.fail("a")
        self.assertFalse(limiter.blocked("a"))
        limiter.fail("a")
        self.assertTrue(limiter.blocked("a"))
        self.assertFalse(limiter.blocked("b"))
        limiter.reset("a")
        self.assertFalse(limiter.blocked("a"))

    def test_old_failures_expire(self):
        limiter = auth.RateLimiter(1, 60)
        with mock.patch.object(auth.time, "monotonic", return_value=1000):
            limiter.fail("a")
            self.assertTrue(limiter.blocked("a"))
        with mock.patch.object(auth.time, "monotonic", return_value=1061):
            self.assertFalse(limiter.blocked("a"))

    def test_the_table_is_trimmed_under_a_flood(self):
        limiter = auth.RateLimiter(3, 60)
        with mock.patch.object(auth.time, "monotonic", return_value=0):
            for i in range(50000):
                limiter.fail(str(i))
        with mock.patch.object(auth.time, "monotonic", return_value=1000):
            limiter.fail("new")
        self.assertEqual(list(limiter._fails), ["new"])


class AccountRuleTests(unittest.TestCase):
    def test_usernames(self):
        for good in ("ab", "Amra.h_1-x", "a" * 32):
            self.assertEqual(auth.validate_username(f" {good} "), good)
        for bad in ("a", "a" * 33, "_x", "a b", "", "čedo", None):
            with self.assertRaises(auth.AuthError, msg=bad):
                auth.validate_username(bad)

    def test_passwords_and_names(self):
        auth.validate_password("x" * 8)
        for bad in ("x" * 7, "x" * 257, None):
            with self.assertRaises(auth.AuthError):
                auth.validate_password(bad)
        self.assertEqual(auth.validate_name("  Amra   H "), "Amra H")
        for bad in ("", "   ", "x" * 61):
            with self.assertRaises(auth.AuthError):
                auth.validate_name(bad)

    def test_temporary_passwords_avoid_lookalikes(self):
        for _ in range(200):
            self.assertRegex(auth.temporary_password(), r"^[a-hj-km-np-zA-HJ-NP-Z2-9]{4}(-[a-hj-km-np-zA-HJ-NP-Z2-9]{4}){2}$")


class UrlTests(unittest.TestCase):
    def test_web_addresses_only(self):
        self.assertEqual(_clean_url(""), "")
        self.assertEqual(_clean_url(" example.com/a "), "https://example.com/a")
        self.assertEqual(_clean_url("example.com:8080/a"), "https://example.com:8080/a")
        self.assertEqual(_clean_url("http://x.y"), "http://x.y")
        for bad in ("javascript:alert(1)", "mailto:a@b.c", "data:text/html,x", "ftp://x.y", "https://",
                    "https://x.y/" + "a" * 500):
            with self.assertRaises(Exception, msg=bad):
                _clean_url(bad)


class LyricsFormatTests(unittest.TestCase):
    def test_fractions_and_separators(self):
        got = _structured("[1:02]a\n[01:02.5]b\n[01:02:25]c\n[01:02.123]d", "A", "T")
        self.assertEqual([ln["start"] for ln in got["line"]], [62000, 62123, 62250, 62500])

    def test_one_untimed_line_makes_it_plain(self):
        got = _structured("[00:01.00]a\nno time", "A", "T")
        self.assertFalse(got["synced"])
        self.assertEqual([ln["value"] for ln in got["line"]], ["a", "no time"])

    def test_metadata_only_or_empty_is_not_synced(self):
        for text in ("", "[ar:x]\n[ti:y]"):
            got = _structured(text, "A", "T")
            self.assertEqual((got["synced"], got["line"]), (False, []))


class TagFormatTests(unittest.TestCase):
    """What the review form writes is what the scanner reads back, for each file type."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="zvuk-tags-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    values = {"title": "Ruža", "artist": "Čola", "albumartist": "Razni", "album": "Đul", "track": 3, "disc": 2,
              "year": 1984, "genre": "Pop; Folk"}

    def round_trip(self, path):
        tags.write(path, self.values, cover_jpeg=fixtures.jpeg())
        got = tags.read(path)
        for key in ("title", "artist", "albumartist", "album", "track", "disc", "year"):
            self.assertEqual(got[key], self.values[key], (path.suffix, key))
        self.assertEqual(got["genres"], ["Pop", "Folk"])
        self.assertTrue(got["has_cover"])
        self.assertEqual(tags.extract_cover(path)[:2], b"\xff\xd8")
        tags.remove_cover(path)
        self.assertFalse(tags.read(path)["has_cover"])
        tags.write(path, {"title": "Only"})
        got = tags.read(path)
        self.assertEqual((got["title"], got["artist"], got["album"], got["genres"]), ("Only", "", "", []))
        self.assertFalse(got["year"])

    def test_mp3(self):
        self.round_trip(fixtures.make_mp3(self.tmp / "a.mp3"))

    def test_flac(self):
        self.round_trip(fixtures.make_flac(self.tmp / "a.flac"))

    def test_wav(self):
        self.round_trip(fixtures.make_wav(self.tmp / "a.wav"))

    def ffmpeg_file(self, name):
        import subprocess
        source = fixtures.make_wav(self.tmp / "s.wav", 1)
        subprocess.run(["ffmpeg", "-v", "error", "-i", str(source), str(self.tmp / name)], check=True)
        return self.tmp / name

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_m4a(self):
        self.round_trip(self.ffmpeg_file("a.m4a"))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_ogg(self):
        self.round_trip(self.ffmpeg_file("a.ogg"))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_opus(self):
        self.round_trip(self.ffmpeg_file("a.opus"))

    def test_broken_files_are_refused(self):
        bad = self.tmp / "b.mp3"
        bad.write_bytes(b"nonsense")
        with self.assertRaises(ValueError):
            tags.read(bad)
        with self.assertRaises(ValueError):
            tags.write(self.tmp / "c.txt", {}) if (self.tmp / "c.txt").write_text("x") else None


class ConfigTests(unittest.TestCase):
    def test_environment(self):
        env = {"ZVUK_MUSIC_DIR": "/m", "ZVUK_DATA_DIR": "/d", "ZVUK_PORT": "1234", "ZVUK_UPLOAD_MAX_MB": "100"}
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = config.from_env()
        self.assertEqual((str(cfg.music_dir), cfg.port, cfg.upload_max_mb), ("/m", 1234, 100))
        self.assertEqual(str(cfg.upload_dir), "/d/uploads")


class ScannerHelperTests(unittest.TestCase):
    def test_cover_file_preference(self):
        self.assertEqual(scanner._best_image(["b.png", "Folder.jpg", "cover.jpg"]), "cover.jpg")
        self.assertEqual(scanner._best_image(["z.png", "Folder.jpg"]), "Folder.jpg")
        self.assertEqual(scanner._best_image(["z.png", "A.jpg"]), "A.jpg")

    def test_ids_ignore_case_and_accents(self):
        self.assertEqual(scanner.artist_id_for("Čola"), scanner.artist_id_for("cola"))
        self.assertNotEqual(scanner.album_id_for("a", "b c"), scanner.album_id_for("a b", "c"))


if __name__ == "__main__":
    unittest.main()
