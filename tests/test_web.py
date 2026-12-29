"""Runs the web player's tests (tests/js/*.test.mjs) with Node's built-in test runner. Skipped without Node."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parent.parent


class WebPlayerTests(unittest.TestCase):
    def test_javascript(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        files = sorted(str(p) for p in (ROOT / "tests" / "js").glob("*.test.mjs"))
        with tempfile.TemporaryDirectory(prefix="zvuk-js-") as tmp:
            scripts = Path(tmp) / "js"
            shutil.copytree(os.environ.get("ZVUK_JS_SRC") or ROOT / "zvuk" / "static" / "js", scripts)
            (Path(tmp) / "package.json").write_text(json.dumps({"type": "module"}))  # so any Node reads .js as modules
            run = subprocess.run([node, "--test", "--test-timeout=20000", *files], capture_output=True, text=True,
                                 timeout=180, env={**os.environ, "ZVUK_JS": str(scripts)})
        self.assertEqual(run.returncode, 0, run.stdout[-6000:] + run.stderr[-3000:])


if __name__ == "__main__":
    unittest.main()
