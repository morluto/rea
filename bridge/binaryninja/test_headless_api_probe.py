import hashlib
import runpy
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[2]
probe = runpy.run_path(str(ROOT / "tests/conformance/binary-ninja/probe_headless_api.py"))
verify = probe["verify"]


class HeadlessProbeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.target = Path(directory.name) / "fixture"
        self.data = b"test executable"
        self.target.write_bytes(self.data)
        self.raw = SimpleNamespace(
            view_type="Raw", start=0x1000, length=len(self.data), read=self.read
        )
        self.view = SimpleNamespace(
            view_type="ELF",
            parent_view=self.raw,
            arch=SimpleNamespace(name="arm64"),
            functions=[
                SimpleNamespace(name=name)
                for name in ("_rea_entry", "rea_branch", "rea_leaf")
            ],
            strings=[SimpleNamespace(value="REA_C_ENTRY")],
            file=SimpleNamespace(close=Mock()),
            update_analysis_and_wait=Mock(),
        )
        self.api = SimpleNamespace(
            load=Mock(return_value=self.view),
            core_ui_enabled=Mock(return_value=False),
            core_version=lambda: "fixture",
            core_product_type=lambda: None,
        )

    def read(self, address, size):
        offset = address - self.raw.start
        return self.data[offset : offset + min(size, 3)]

    def test_uses_raw_start_and_short_reads_and_closes_after_analysis(self):
        result = verify(self.api, self.target, "ELF")
        self.api.load.assert_called_once_with(str(self.target), update_analysis=False)
        self.view.update_analysis_and_wait.assert_called_once_with()
        self.view.file.close.assert_called_once_with()
        self.assertEqual(result["target_sha256"], hashlib.sha256(self.data).hexdigest())
        self.assertIsNone(result["product_type"])

    def assert_rejected_before_analysis(self, reason):
        with self.assertRaisesRegex(ValueError, reason):
            verify(self.api, self.target, "ELF")
        self.view.update_analysis_and_wait.assert_not_called()
        self.view.file.close.assert_called_once_with()

    def test_rejects_gui(self):
        self.api.core_ui_enabled.return_value = True
        self.assert_rejected_before_analysis("GUI")

    def test_rejects_mapped_fallback(self):
        self.view.view_type = "Mapped"
        self.assert_rejected_before_analysis("Expected ELF")

    def test_rejects_missing_parent(self):
        self.view.parent_view = None
        self.assert_rejected_before_analysis("no Raw parent")

    def test_rejects_incomplete_raw_reads(self):
        self.raw.length += 1
        self.assert_rejected_before_analysis("stopped before the end")

    def test_rejects_a_different_complete_file(self):
        self.target.write_bytes(b"x" * len(self.data))
        self.assert_rejected_before_analysis("differs from the fixture")

    def test_closes_on_analysis_error(self):
        self.view.update_analysis_and_wait.side_effect = RuntimeError("analysis failed")
        with self.assertRaisesRegex(RuntimeError, "analysis failed"):
            verify(self.api, self.target, "ELF")
        self.view.file.close.assert_called_once_with()

    def test_rejects_missing_function(self):
        self.view.functions.pop()
        with self.assertRaisesRegex(ValueError, "function inventory"):
            verify(self.api, self.target, "ELF")
        self.view.file.close.assert_called_once_with()

    def test_rejects_missing_string(self):
        self.view.strings = []
        with self.assertRaisesRegex(ValueError, "REA_C_ENTRY"):
            verify(self.api, self.target, "ELF")
        self.view.file.close.assert_called_once_with()

    def test_checks_input_after_close(self):
        self.view.file.close.side_effect = lambda: self.target.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed during analysis or close"):
            verify(self.api, self.target, "ELF")
        self.view.file.close.assert_called_once_with()
