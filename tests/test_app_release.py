"""Uploading and offering the Android app."""
import io
import tempfile
import unittest
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from zvuk import app as zapp
from zvuk import config

KEY = "k" * 40


def apk(name="AndroidManifest.xml"):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr(name, "x")
    return out.getvalue()


class AppReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "music").mkdir()
        self.settings = config.Settings(music_dir=root / "music", data_dir=root / "data", upload_dir=root / "data" / "up",
                                        admin_password="devpassword1", app_key=KEY)
        self.client = TestClient(zapp.create_app(self.settings, start_scanner=False))

    def put(self, code, name, body, key=KEY):
        return self.client.put(f"/api/app?versionCode={code}&versionName={name}", content=body,
                               headers={"X-Zvuk-App-Key": key})

    def test_upload_replaces_and_offers(self):
        self.assertEqual(self.client.get("/api/app").status_code, 404)
        self.assertEqual(self.put(6, "0.6.0", apk()).status_code, 200)
        self.assertEqual(self.put(7, "0.7.0", apk()).json()["versionCode"], 7)
        self.assertEqual([p.name for p in (self.settings.data_dir / "app").iterdir()], ["zvuk-7-0.7.0.apk"])
        self.assertEqual(self.client.get("/api/app/download").content,
                         (self.settings.data_dir / "app" / "zvuk-7-0.7.0.apk").read_bytes())

    def test_refuses(self):
        self.assertEqual(self.put(7, "0.7.0", apk(), key="wrong").status_code, 403)
        self.assertEqual(self.put(7, "../x", apk()).status_code, 400)
        self.assertEqual(self.put(7, "0.7.0", b"not a zip").status_code, 400)
        self.assertEqual(self.put(7, "0.7.0", apk("other.txt")).status_code, 400)
        self.assertEqual(self.put(7, "0.7.0", apk()).status_code, 200)
        self.assertEqual(self.put(6, "0.6.0", apk()).status_code, 409)
        self.assertEqual(list((self.settings.data_dir / "app").glob("*.tmp")), [])

    def test_off_without_a_key(self):
        self.settings.app_key = ""
        self.assertEqual(self.put(7, "0.7.0", apk(), key="").status_code, 404)


if __name__ == "__main__":
    unittest.main()
