"""M10 productization tests: clean venv offline install, multi-tab Studio, settings, crash recovery, MCP lifecycle, file assoc & large-doc performance."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

from penx import __version__, benchmark, editor_ops, file_assoc, lifecycle, settings
from penx.penio import load
from penx.session import DocumentSession, RecoveryStore
from penx.studio import Studio

from .helpers import VALID, run_cli

ROOT = Path(__file__).resolve().parents[1]


class PackagingAndOfflineInstall(unittest.TestCase):
    def test_version_and_docs_and_license_exist(self):
        self.assertEqual(__version__, "1.0.0")
        for rel in ("pyproject.toml", "LICENSE", "THIRD_PARTY_NOTICES.md",
                    "packaging/penx.spec", "packaging/build_wheelhouse.py", "packaging/install_offline.ps1",
                    "docs/user-guide.md", "docs/developer-guide.md", "docs/feature-matrix.md"):
            self.assertTrue((ROOT / rel).is_file(), f"Missing release file: {rel}")

    def test_clean_venv_offline_install_and_cli_smoke(self):
        """Build a wheel locally with zero network access, install into a fresh venv with --no-index, and run penx."""
        with tempfile.TemporaryDirectory(prefix="penx-offline-") as d:
            tmp = Path(d)
            wheelhouse = tmp / "wheelhouse"
            wheelhouse.mkdir()
            # Build wheel locally (zero internet required via --no-build-isolation --no-deps)
            build = subprocess.run(
                [sys.executable, "-m", "pip", "wheel", "--no-build-isolation", "--no-deps",
                 "--wheel-dir", str(wheelhouse), str(ROOT)],
                capture_output=True, text=True, timeout=60,
            )
            self.assertEqual(build.returncode, 0, build.stdout + build.stderr)
            wheels = list(wheelhouse.glob("penx-1.0.0-*.whl"))
            self.assertEqual(len(wheels), 1, list(wheelhouse.iterdir()))

            # Create clean isolated venv and install strictly offline (--no-index)
            venv_dir = tmp / "venv"
            mk = subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], capture_output=True, text=True, timeout=60)
            self.assertEqual(mk.returncode, 0, mk.stderr)
            vpy = venv_dir / ("Scripts" if sys.platform == "win32" else "bin") / ("python.exe" if sys.platform == "win32" else "python")
            vpenx = venv_dir / ("Scripts" if sys.platform == "win32" else "bin") / ("penx.exe" if sys.platform == "win32" else "penx")

            inst = subprocess.run(
                [str(vpy), "-m", "pip", "install", "--no-index", "--no-deps", "--find-links", str(wheelhouse), "penx"],
                capture_output=True, text=True, timeout=60,
            )
            self.assertEqual(inst.returncode, 0, inst.stdout + inst.stderr)
            self.assertTrue(vpenx.is_file())

            # Smoke test installed console entrypoint in clean isolated environment!
            env = {**os.environ, "PENX_PEN_APP": ""}
            ver = subprocess.run([str(vpenx), "--version"], capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(ver.returncode, 0, ver.stderr)
            self.assertIn("1.0.0", ver.stdout)

            work = tmp / "work"
            work.mkdir()
            fx = work / "sample.pen"
            self.assertEqual(subprocess.run([str(vpenx), "fixture", str(fx)], env=env, timeout=30).returncode, 0)
            self.assertEqual(subprocess.run([str(vpenx), "validate", str(fx)], env=env, timeout=30).returncode, 0)
            self.assertEqual(subprocess.run([str(vpenx), "export", str(fx), "-f", "svg", "-o", str(work / "svg")],
                                            env=env, timeout=30).returncode, 0)
            self.assertTrue(any((work / "svg").glob("*.svg")))
            self.assertEqual(subprocess.run([str(vpenx), "tokens", str(fx), "-o", str(work / "tok")],
                                            env=env, timeout=30).returncode, 0)
            self.assertTrue((work / "tok" / "tokens.json").is_file())


class TabsSettingsRecoveryLifecycleAndAssoc(unittest.TestCase):
    def test_multi_tab_persistent_settings_and_crash_recovery_e2e(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            f1, f2 = root / "one.pen", root / "two.pen"
            for f, title in ((f1, "Doc One"), (f2, "Doc Two")):
                f.write_text(json.dumps({
                    "version": "2.26",
                    "children": [{"type": "page", "id": "pg", "name": title, "children": [
                        {"type": "text", "id": "t1", "content": title}
                    ]}],
                }), encoding="utf-8")
            rec_dir = root / "recovery"
            set_file = root / "settings.json"

            # 1. Open both tabs, edit f1 WITHOUT saving (simulating crash/unclean exit!)
            with Studio([f1, f2], recovery_dir=rec_dir, settings_path=set_file) as st1:
                self.assertEqual(len(st1.tabs), 2)
                st1.switch_tab(0)
                st1.apply_op({"op": "update", "ids": ["t1"], "props": {"content": "Unsaved Crash Edit"}})
                # Update persistent settings over HTTP
                opener = build_opener(ProxyHandler({}))
                req = Request(st1.url + "settings",
                              data=json.dumps({"theme": "light", "defaultZoom": 125}).encode("utf-8"),
                              headers={"Content-Type": "application/json"}, method="POST")
                with opener.open(req, timeout=5) as resp:
                    saved_set = json.loads(resp.read())
                self.assertEqual(saved_set["theme"], "light")
                self.assertEqual(saved_set["defaultZoom"], 125)
                # Exit WITHOUT saving f1!

            # Disk file still has original content
            self.assertEqual(load(f1).doc["children"][0]["children"][0]["content"], "Doc One")

            # 2. Reopen in a fresh Studio -> settings persisted + crash recovery detected & restored!
            with Studio([f1], recovery_dir=rec_dir, settings_path=set_file) as st2:
                loaded_set = st2.settings_store.load()
                self.assertEqual(loaded_set["theme"], "light")
                self.assertEqual(loaded_set["defaultZoom"], 125)
                self.assertIn(str(f1.resolve()), loaded_set["recentFiles"])

                cur_state = st2.state()
                self.assertTrue(cur_state["hasRecovery"])
                restored = st2.restore_recovery()
                self.assertTrue(restored["ok"])
                self.assertEqual(st2.current.doc["children"][0]["children"][0]["content"], "Unsaved Crash Edit")
                st2.save()

            self.assertEqual(load(f1).doc["children"][0]["children"][0]["content"], "Unsaved Crash Edit")

    def test_mcp_lifecycle_and_client_config_and_file_assoc_dry_run(self):
        with tempfile.TemporaryDirectory() as d:
            rdir = Path(d) / "rt"
            lc = lifecycle.McpLifecycle(rdir, doc_path=VALID)
            sf = lc.start(preview_url="http://127.0.0.1:9999/tok/")
            self.assertTrue(sf.is_file())
            sessions = lifecycle.McpLifecycle.list_sessions(rdir)
            self.assertEqual(len(sessions), 1)
            self.assertEqual(sessions[0]["pid"], os.getpid())
            lc.stop()
            self.assertFalse(sf.exists())

            for preset in ("claude", "cursor", "codex", "antigravity"):
                code, out, err = run_cli("mcp-config", "--client", preset, "--file", VALID)
                self.assertEqual(code, 0, err)
                cfg = json.loads(out)
                self.assertTrue("mcpServers" in cfg or "mcp_servers" in cfg)

            # Dry-run file association never mutates registry and returns exact plan
            code, out, err = run_cli("install-assoc", "--dry-run", "--json")
            self.assertEqual(code, 0, err)
            plan = json.loads(out)
            self.assertTrue(plan["dryRun"])
            self.assertFalse(plan["applied"])
            self.assertEqual(len(plan["actions"]), 4)


class LargeDocumentPerformance(unittest.TestCase):
    def test_incremental_layout_and_partial_render_speedup_on_large_doc(self):
        rep = benchmark.benchmark_scale(1000)
        self.assertEqual(rep["actualNodes"], 1000)
        self.assertEqual(rep["validationErrors"], 0)
        self.assertEqual(rep["boxes"], 1001)  # 1000 nodes + 1 page
        # Incremental single-card edit must be strictly faster than full layout!
        self.assertLess(rep["layoutIncrementalMs"], rep["layoutFullMs"])
        # Viewport-culled partial render must cull off-screen cards!
        self.assertGreater(rep["renderPartialCulledRoots"], 100)
        self.assertLess(rep["renderPartialElements"], rep["renderFullElements"])


if __name__ == "__main__":
    unittest.main()
