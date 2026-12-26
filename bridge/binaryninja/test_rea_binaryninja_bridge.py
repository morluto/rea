import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch


def load_bridge():
    spec = importlib.util.spec_from_file_location(
        "rea_binaryninja_bridge",
        os.path.join(os.path.dirname(__file__), "rea_binaryninja_bridge.py"),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bridge = load_bridge()

RAW_BYTES = b"MZ" + bytes(range(64))
RAW_DIGEST = hashlib.sha256(RAW_BYTES).hexdigest()


class Enum:
    def __init__(self, name, value=None):
        self.name = name
        self.value = value


class Range:
    def __init__(self, start, end):
        self.start = start
        self.end = end


class Symbol:
    def __init__(self, name, auto=False, type_name="FunctionSymbol"):
        self.short_name = self.full_name = self.raw_name = name
        self.auto = auto
        self.type = Enum(type_name)


class Site:
    def __init__(self, address, function=None):
        self.address = address
        self.function = function


class Block:
    def __init__(self, start, end, successors=()):
        self.start = start
        self.end = end
        self.outgoing_edges = [
            types.SimpleNamespace(target=types.SimpleNamespace(start=s)) for s in successors
        ]


class Variable:
    def __init__(self, name, type_text, source, storage):
        self.name = name
        self.type = type_text
        self.source_type = Enum(source)
        self.storage = storage


class Function:
    def __init__(self, start, name, ranges, auto=False, thunk=False):
        self.start = start
        self.name = name
        self.symbol = Symbol(name, auto)
        self.address_ranges = [Range(*r) for r in ranges]
        self.is_thunk = thunk
        self.callee_addresses = []
        self.caller_sites = []
        self.call_sites = []
        self.basic_blocks = [Block(start, start + 8, [start + 8]), Block(start + 8, ranges[-1][1])]
        self.vars = [Variable("var_8", "int32_t", "StackVariableSourceType", -8)]
        self.comment = ""
        self.comments = {}
        self.instructions = [
            (["nop"], start + 4),
            (["ret"], start),
        ]


class StringRef:
    def __init__(self, start, value, type_name="AsciiString", raw=None):
        self.start = start
        self.value = value
        self.raw = value.encode("utf-8") if raw is None else raw
        self.length = len(self.raw)
        self.type = Enum(type_name)


class RawView:
    view_type = "Raw"
    start = 0

    def __init__(self, data):
        self._data = data
        self.length = len(data)

    def read(self, offset, length):
        return self._data[offset : offset + length]


class FakeView:
    def __init__(self, view_type="PE", raw=RAW_BYTES):
        self.view_type = view_type
        self.parent_view = RawView(raw)
        self.arch = types.SimpleNamespace(name="x86_64")
        self.platform = types.SimpleNamespace(name="windows-x86_64")
        self.entry_point = 0x1000
        self.start = 0x0
        self.end = 0x4000
        self.length = 0x4000
        self.address_size = 8
        self.endianness = Enum("LittleEndian")
        self.analysis_info = types.SimpleNamespace(state=2)
        self.has_symbols = True
        self.relocatable = False
        self.segments = []
        self.sections = {}
        self.file = types.SimpleNamespace(close=self._close)
        self.closed = False
        self.analysis_waited = False
        main = Function(0x1000, "main", [(0x1000, 0x1010), (0x1010, 0x1020), (0x1030, 0x1040)])
        helper = Function(0x2000, "sub_2000", [(0x2000, 0x2010)], auto=True)
        helper.caller_sites = [Site(0x1004, main)]
        main.call_sites = [Site(0x1004, main), Site(0x1008, main)]
        self.functions = [helper, main]
        self.strings = [
            StringRef(0x3000, "hello"),
            StringRef(0x3010, "wide", "Utf16String", "\ufeffwide".encode("utf-16-le")),
        ]
        self._callees = {0x1004: [0x2000], 0x1008: []}
        self._code_refs = {0x2000: [Site(0x1004, main)]}
        self._data_refs = {0x3000: [0x1004]}

    def _close(self):
        self.closed = True

    def update_analysis_and_wait(self):
        self.analysis_waited = True

    def get_function_at(self, address):
        return next((f for f in self.functions if f.start == address), None)

    def get_functions_containing(self, address):
        return [
            f for f in self.functions if any(r.start <= address < r.end for r in f.address_ranges)
        ]

    def get_segment_at(self, address):
        return object() if address < 0x4000 else None

    def get_sections_at(self, address):
        return []

    def get_symbol_at(self, address):
        return None

    def get_callers(self, address):
        return []

    def get_symbols_by_name(self, name):
        return []

    def get_symbols_by_raw_name(self, name):
        return []

    def get_callees(self, address, function=None):
        return list(self._callees.get(address, []))

    def get_code_refs(self, address):
        return list(self._code_refs.get(address, []))

    def get_data_refs(self, address):
        return list(self._data_refs.get(address, []))

    def get_code_refs_from(self, address, function=None):
        return [0x2000] if address == 0x1004 else []

    def get_data_refs_from(self, address):
        return [0x3000] if address == 0x1004 else []

    def get_string_at(self, address):
        return next((s for s in self.strings if s.start == address), None)

    def get_next_linear_disassembly_lines(self, cursor):
        if cursor.done:
            return []
        cursor.done = True
        cursor.after_end = True
        return cursor.lines


class FakeCursor:
    def __init__(self, linear):
        self.lines = linear.lines
        self.done = False
        self.after_end = False

    def seek_to_begin(self):
        pass


class FakeLine:
    def __init__(self, text, line_type, address):
        self.text = text
        self.type = Enum(line_type)
        self.contents = types.SimpleNamespace(address=address)

    def __str__(self):
        return self.text


def make_fake_binaryninja(view_factory):
    bn = types.ModuleType("binaryninja")
    bn.loads = []

    def load(path, update_analysis=True, **_):
        bn.loads.append((path, update_analysis))
        return view_factory(path)

    bn.load = load
    bn.core_version = lambda: "6.0.10905"
    bn.core_build_id = lambda: 42
    bn.core_product = lambda: "Binary Ninja"
    bn.core_product_type = lambda: "Fixture"
    bn.core_license_count = lambda: 1
    bn.core_ui_enabled = lambda: False
    bn.enums = types.SimpleNamespace(
        AnalysisState=lambda value: Enum({2: "IdleState"}.get(value, "Unknown"), value),
        DisassemblyOption=types.SimpleNamespace(ShowAddress=1, WaitForIL=2),
    )
    bn.DisassemblySettings = lambda: types.SimpleNamespace(set_option=lambda *_: None)
    bn.LinearViewObject = types.SimpleNamespace(
        single_function_language_representation=lambda function, settings: types.SimpleNamespace(
            lines=[
                FakeLine("", "FunctionHeaderStartLineType", function.start),
                FakeLine(
                    "  int32_t %s()" % function.name, "FunctionHeaderLineType", function.start
                ),
                FakeLine("{", "BasicLineType", function.start),
                FakeLine("    return 0;", "BasicLineType", function.start + 4),
                FakeLine("}", "FunctionEndLineType", function.start),
                FakeLine("", "BlankLineType", function.start),
            ]
        )
    )
    bn.LinearViewCursor = FakeCursor
    return bn


def fixture_api(package_file):
    log = Path(package_file).parents[2] / "events"

    def record(stage):
        with log.open("a", encoding="utf-8", newline="\n") as stream:
            stream.write(stage + "\n")

    def product():
        record("initialization refused")
        raise RuntimeError("Fixture license unavailable")

    def view_for(path):
        if (log.parent / "refuse-load").exists():
            record("refused")
            return None
        hold = log.parent / "hold-load"
        if hold.exists():
            record("loading")
            (log.parent / "loading.pid").write_text(str(os.getpid()), encoding="ascii")
            while hold.exists():
                time.sleep(0.02)
        view = FakeView("ELF", Path(path).read_bytes())
        view.platform.name = "linux-x86_64"
        if (log.parent / "shared-name").exists():
            for function in view.functions:
                function.symbol.raw_name = "shared"
        view.strings.append(StringRef(0x3020, "bad\ufffd", "Utf8String", b"bad\xff"))
        close = view.file.close

        def close_and_record():
            close()
            record("closed")

        view.file.close = close_and_record
        record("opened")
        return view

    if not (sys.flags.isolated and sys.flags.utf8_mode and sys.dont_write_bytecode):
        raise RuntimeError("expected isolated UTF-8 Python without bytecode writes")
    bn = make_fake_binaryninja(view_for)
    if (log.parent / "refuse-initialization").exists():
        bn.core_product = product
    bn.LogLevel = types.SimpleNamespace(WarningLog=1)
    bn.disable_default_log = lambda: None
    bn.log_to_stderr = lambda _level: None
    return {key: value for key, value in vars(bn).items() if not key.startswith("__")}


class Writer:
    def __init__(self):
        self.frames = []

    def send(self, frame):
        self.frames.append(json.loads(json.dumps(frame)))


def run(requests, view_factory=lambda path: FakeView()):
    bn = make_fake_binaryninja(view_factory)
    writer = Writer()
    lines = ({"max_reply_bytes": 1024 * 1024, **r} if isinstance(r, dict) else r for r in requests)
    stdin = io.StringIO("".join(json.dumps(r) + "\n" for r in lines))
    code = bridge.serve(bn, "/opt/bn/python", stdin, writer)
    return code, writer.frames, bn


OPEN = {
    "id": 1,
    "op": "open",
    "params": {"path": "/tmp/t.exe", "sha256": RAW_DIGEST, "format": "pe"},
}


class HelpersTest(unittest.TestCase):
    def test_merge_ranges_orders_and_joins_adjacent_ranges(self):
        self.assertEqual(
            bridge.ReplyBudget(1024).merge_ranges(
                [(0x20, 0x30), (0x10, 0x20), (0x40, 0x50), (0x48, 0x4C), (5, 5)]
            ),
            [(0x10, 0x30), (0x40, 0x50)],
        )

    def test_parse_address_requires_hex_prefix(self):
        self.assertEqual(bridge.parse_address("0x1F"), 31)
        with self.assertRaises(bridge.BridgeError) as failure:
            bridge.parse_address("1f")
        self.assertEqual(failure.exception.code, "invalid_address")
        with self.assertRaises(bridge.BridgeError):
            bridge.parse_address(31)


class ReplyBudgetTest(unittest.TestCase):
    def test_nested_collections_stop_before_consuming_the_whole_source(self):
        class Rows:
            fetched = 0

            def __len__(self):
                return 50000

            def __iter__(self):
                for index in range(len(self)):
                    self.fetched += 1
                    if self.fetched > 256:
                        raise AssertionError("enumerated past the reply budget")
                    address = 0x5000 + 2 * index
                    if source == "functions":
                        yield Function(address, "main", [(address, address + 1)])
                    elif source == "symbols":
                        symbol = Symbol("imported")
                        symbol.address = address
                        yield symbol
                    elif source == "ranges":
                        yield Range(address, address + 1)
                    elif source == "sites":
                        yield Site(address)
                    elif source == "references":
                        yield Block(address, address + 1)
                    else:
                        yield types.SimpleNamespace(
                            target=types.SimpleNamespace(start=address)
                        )

        for source in ("functions", "symbols", "ranges", "sites", "references", "successors"):
            with self.subTest(source=source):
                view = FakeView()
                main = view.get_function_at(0x1000)
                rows = Rows()
                params = {"procedure": "main"}
                if source == "functions":
                    view.functions = rows
                elif source == "symbols":
                    params = {"procedure": "imported", "facets": ["callers"]}
                    view.get_symbols_by_name = lambda name: rows
                elif source == "ranges":
                    main.address_ranges = rows
                elif source == "sites":
                    params["facets"] = ["callees"]
                    main.call_sites = rows
                elif source == "references":
                    params["facets"] = ["references"]
                    main.basic_blocks = rows
                    view.get_data_refs = lambda target: [0x4000]
                else:
                    params["facets"] = ["blocks"]
                    main.basic_blocks[0].outgoing_edges = rows
                _, frames, _ = run(
                    [
                        OPEN,
                        {"op": "function", "id": 2, "params": params, "max_reply_bytes": 1024},
                        {"op": "health", "id": 3},
                        {"op": "close", "id": 4},
                    ],
                    lambda _: view,
                )
                self.assertEqual(frames[2]["error"]["code"], "reply_limit")
                self.assertEqual(frames[2]["error"]["details"]["maximum_bytes"], 1024)
                self.assertGreater(frames[2]["error"]["details"]["bytes_at_least"], 1024)
                self.assertLess(rows.fetched, 256)
                self.assertTrue(frames[3]["result"]["open"])
                self.assertTrue(view.closed)

    def test_compact_nested_results_fit_the_exact_wire_budget(self):
        def compact_view(_):
            view = FakeView()
            main = view.get_function_at(0x1000)
            main.address_ranges = [Range(i, i + 1) for i in reversed(range(0x1000, 0x2000))]
            main.call_sites = [Site(0x1008)] * 1000
            main.basic_blocks = [Block(0x1000, 0x2000, [0x2000] * 1000)]
            return view

        query = {
            "op": "function",
            "id": 2,
            "params": {"procedure": "main", "facets": ["blocks", "callees"]},
        }
        _, frames, _ = run([OPEN, query], compact_view)
        expected = frames[2]["result"]
        self.assertEqual(
            expected["procedure"]["body"]["ranges"], [{"start": "0x1000", "end": "0x1fff"}]
        )
        self.assertEqual(expected["callees"]["unresolved_sites"], ["0x1008"])
        self.assertEqual(expected["basic_blocks"][0]["successors"], ["0x2000"])
        size = len(json.dumps(frames[2], separators=(",", ":")))
        _, frames, _ = run(
            [OPEN, {**query, "max_reply_bytes": size - 1}, {**query, "max_reply_bytes": size}],
            compact_view,
        )
        self.assertEqual(frames[2]["error"]["code"], "reply_limit")
        self.assertEqual(frames[3]["result"], expected)

    def test_exact_ascii_json_size_and_envelope_expansion(self):
        for value in (
            [],
            {},
            0,
            -1234567890123456789,
            2**64 - 1,
            1.2e-23,
            None,
            True,
            False,
            "",
            "a" * 4095 + "👋",
            "a" * 4095 + "👋" + "\x00",
            {"\x1f": ["é", "\n", "\r", "\\", '"', "\x7f", "\ud800", "x" * 4097]},
        ):
            frame = {"ok": True, "id": 1, "result": value}
            encoded = json.dumps(frame, ensure_ascii=True, separators=(",", ":"))
            writer = Writer()
            bridge.send_reply(writer, frame, len(encoded))
            self.assertEqual(writer.frames, [frame])
            bridge.send_reply(writer, frame, len(encoded) - 1)
            self.assertEqual(writer.frames[1]["error"]["code"], "reply_limit")
            self.assertGreaterEqual(
                writer.frames[1]["error"]["details"]["bytes_at_least"], len(encoded)
            )

    def test_nonfinite_numbers_still_fail_before_any_reply_is_written(self):
        for value in (float("nan"), float("inf"), -float("inf")):
            writer = Writer()
            with self.assertRaises(ValueError):
                bridge.send_reply(writer, {"ok": True, "id": 1, "result": value}, 256)
            self.assertEqual(writer.frames, [])

    def test_collection_stops_before_materializing_every_function_and_allows_retry(self):
        class Inventory:
            fetched = 0

            def __len__(self):
                return 50000

            def __iter__(self):
                for i in range(len(self)):
                    self.fetched += 1
                    if self.fetched > 15:
                        raise AssertionError("enumerated past the byte limit")
                    yield Function(i, "function", [(i, i + 1)])

        view = FakeView()
        view.functions = Inventory()
        _, frames, _ = run(
            [
                OPEN,
                {"op": "functions", "id": 2, "max_reply_bytes": 1024},
                {"op": "health", "id": 3},
                {"op": "close", "id": 4},
            ],
            lambda _: view,
        )
        self.assertEqual(frames[2]["error"]["code"], "reply_limit")
        self.assertNotIn("result", frames[2])
        self.assertLess(view.functions.fetched, 15)
        self.assertTrue(frames[3]["result"]["open"])
        self.assertTrue(view.closed)

    def test_unicode_string_limit_is_per_request_and_precedes_partial_output(self):
        view = FakeView()
        view.strings = [StringRef(0x3000, "👋" * 500, "Utf8String")]
        _, frames, _ = run(
            [
                OPEN,
                {"op": "strings", "id": 2, "max_reply_bytes": 1024},
                {"op": "strings", "id": 3, "max_reply_bytes": 8192},
            ],
            lambda _: view,
        )
        self.assertEqual(frames[2]["error"]["details"]["maximum_bytes"], 1024)
        self.assertEqual(frames[3]["result"][0]["value"], view.strings[0].value)

    def test_impossible_string_size_is_rejected_before_reading_vendor_bytes(self):
        class LargeString:
            start = 0x3000
            type = Enum("Utf32String")
            length = 4 * 1025
            read = False

            @property
            def raw(self):
                self.read = True
                return ("t" * 1024).encode("utf-32")

            @property
            def value(self):
                return self.raw.decode("utf-32")

        view = FakeView()
        large = LargeString()
        small = "a" * 400
        view.strings = [large, StringRef(0x4000, small, "Utf32String", small.encode("utf-32"))]
        _, frames, _ = run(
            [
                OPEN,
                {"id": 2, "op": "strings", "max_reply_bytes": 1024},
                {
                    "id": 3,
                    "op": "strings",
                    "max_reply_bytes": 1024,
                    "params": {"address": "0x4000"},
                },
            ],
            lambda _: view,
        )
        self.assertEqual(frames[2]["error"]["code"], "reply_limit")
        self.assertFalse(large.read)
        self.assertEqual(frames[3]["result"][0]["value"], small)

    def test_oversize_request_drain_does_not_execute_a_suffix(self):
        writer = Writer()
        stream = io.StringIO("x" * (bridge.MAX_REQUEST_BYTES + 16) + json.dumps(OPEN) + "\n")
        bridge.serve(
            make_fake_binaryninja(lambda path: FakeView()), "/opt/bn/python", stream, writer
        )
        self.assertEqual(len(writer.frames), 2)
        self.assertEqual(writer.frames[1]["error"]["code"], "invalid_request")


class ApiSelectionTest(unittest.TestCase):
    def test_rejects_directory_arguments_before_searching_for_the_package(self):
        with (
            patch.object(sys, "path", list(sys.path)),
            patch.object(sys, "stderr", io.StringIO()),
            patch.object(bridge, "ProtocolWriter", return_value=Writer()),
            patch.object(importlib.util, "find_spec", return_value=None) as find_spec,
        ):
            code = bridge.main(["bridge.py", "--api-dir", "/other/python"])
            self.assertEqual(code, 2)
            find_spec.assert_not_called()

    def test_import_uses_the_selected_package_even_with_another_installation(self):
        for selection in ("installed", "missing", "preloaded"):
            with self.subTest(selection=selection), tempfile.TemporaryDirectory() as root:
                selected = Path(root, "selected installation", "python").resolve()
                selected.mkdir(parents=True)
                other = Path(root, "other", "python")
                other_package = other / "binaryninja"
                other_package.mkdir(parents=True)
                marker = other / "imported"
                (other_package / "__init__.py").write_text(
                    "from pathlib import Path\nPath(%r).touch()\n" % str(marker),
                    encoding="utf-8",
                )
                if selection != "missing":
                    package = selected / "binaryninja"
                    package.mkdir(parents=True)
                    (package / "__init__.py").write_text(
                        "class LogLevel: WarningLog = 1\n"
                        "def disable_default_log(): pass\n"
                        "def log_to_stderr(level): pass\n",
                        encoding="utf-8",
                    )
                writer = Writer()
                with (
                    patch.object(sys, "path", [str(other), *sys.path]),
                    patch.dict(sys.modules),
                    patch.object(bridge, "ProtocolWriter", return_value=writer),
                    patch.object(bridge, "serve", return_value=0) as serve,
                ):
                    sys.modules.pop("binaryninja", None)
                    if selection == "preloaded":
                        importlib.import_module("binaryninja")
                        marker.unlink()
                    previous = os.getcwd()
                    try:
                        os.chdir(selected)
                        code = bridge.main(["bridge.py", "--api-from-cwd"])
                    finally:
                        os.chdir(previous)
                    self.assertFalse(marker.exists(), "an unselected package ran")
                    if selection == "installed":
                        self.assertEqual(code, 0, writer.frames)
                        self.assertEqual(serve.call_args.args[1], str(selected))
                        loaded = serve.call_args.args[0]
                        self.assertTrue(Path(loaded.__file__).samefile(package / "__init__.py"))
                    else:
                        self.assertEqual(code, 3)
                        serve.assert_not_called()
                        self.assertEqual(writer.frames[0]["event"], "fatal")
                        self.assertEqual(writer.frames[0]["code"], "import_failed")
                        self.assertEqual(writer.frames[0]["api_dir"], str(selected))


class ServeTest(unittest.TestCase):
    def test_transport_loss_after_open_closes_the_owned_view(self):
        class LostConnection(Writer):
            def send(self, frame):
                if frame.get("id") == 1:
                    raise BrokenPipeError()
                super().send(frame)

        view = FakeView()
        stream = io.StringIO(json.dumps({**OPEN, "max_reply_bytes": 4096}) + "\n")
        with self.assertRaises(BrokenPipeError):
            bridge.serve(
                make_fake_binaryninja(lambda _: view), "/opt/bn/python", stream, LostConnection()
            )
        self.assertTrue(view.closed)

    def test_ready_frame_reports_engine_and_isolation_facts(self):
        _code, frames, _bn = run([])
        self.assertEqual(frames[0]["event"], "ready")
        self.assertEqual(frames[0]["core_version"], "6.0.10905")
        self.assertEqual(frames[0]["api_dir"], "/opt/bn/python")
        self.assertFalse(frames[0]["ui_enabled"])

    def test_open_verifies_digest_before_analysis_and_reports_the_view(self):
        _code, frames, bn = run([OPEN, {"id": 2, "op": "health"}, {"id": 3, "op": "close"}])
        self.assertEqual(bn.loads, [("/tmp/t.exe", False)])
        opened = frames[1]
        self.assertTrue(opened["ok"], opened)
        self.assertEqual(opened["result"]["view_type"], "PE")
        self.assertEqual(opened["result"]["analysis_state"], "IdleState")
        self.assertEqual(opened["result"]["function_count"], 2)
        self.assertEqual(frames[2]["result"]["open"], True)
        self.assertEqual(frames[3]["result"], {"closed": True})

    def test_open_hashes_the_entire_raw_address_range_despite_short_reads(self):
        view = FakeView()
        raw = view.parent_view
        raw.start = 0x5000
        calls = []

        def read(address, length):
            calls.append((address, length))
            offset = address - raw.start
            return RAW_BYTES[offset : offset + min(length, 13)]

        raw.read = read
        _code, frames, _bn = run([OPEN], lambda _: view)
        self.assertTrue(frames[1]["ok"], frames[1])
        self.assertEqual(frames[1]["result"]["raw_sha256"], RAW_DIGEST)
        self.assertEqual(frames[1]["result"]["raw_length"], len(RAW_BYTES))
        self.assertEqual(calls[0], (raw.start, len(RAW_BYTES)))
        self.assertEqual(calls[-1], (raw.start + len(RAW_BYTES) - 1, 1))
        self.assertTrue(view.analysis_waited)
        self.assertTrue(view.closed)

    def test_open_refuses_an_incomplete_or_changing_raw_view_before_analysis(self):
        for behavior in ("stalled", "oversized", "shrunk", "moved"):
            with self.subTest(behavior=behavior):
                view = FakeView()
                raw = view.parent_view

                def read(address, length):
                    if behavior == "stalled":
                        return b""
                    if behavior == "oversized":
                        return RAW_BYTES + b"!"
                    if behavior == "shrunk":
                        raw.length -= 1
                    else:
                        raw.start += 1
                    return RAW_BYTES

                raw.read = read
                _code, frames, _bn = run([OPEN], lambda _: view)
                self.assertFalse(frames[1]["ok"], frames[1])
                self.assertEqual(frames[1]["error"]["code"], "identity_unavailable")
                self.assertFalse(view.analysis_waited)
                self.assertTrue(view.closed)

    def test_open_rejects_a_digest_mismatch_and_closes_the_view(self):
        views = []

        def factory(path):
            view = FakeView(raw=b"different")
            views.append(view)
            return view

        _code, frames, _bn = run([OPEN], factory)
        self.assertFalse(frames[1]["ok"])
        self.assertEqual(frames[1]["error"]["code"], "digest_mismatch")
        self.assertEqual(frames[1]["error"]["details"]["expected_sha256"], RAW_DIGEST)
        self.assertTrue(views[0].closed)
        self.assertFalse(views[0].analysis_waited)

    def test_open_rejects_a_view_type_mismatch(self):
        _code, frames, _bn = run([OPEN], lambda path: FakeView(view_type="Mapped"))
        self.assertEqual(frames[1]["error"]["code"], "view_type_mismatch")

    def test_string_count_is_lazy_and_belongs_to_the_open_view(self):
        from unittest.mock import PropertyMock, patch

        first = FakeView()
        views = iter([first, FakeView()])
        session = bridge.Session(make_fake_binaryninja(lambda path: next(views)))
        session.budget = bridge.ReplyBudget(1024 * 1024)
        strings = PropertyMock(return_value=first.strings)
        with patch.object(FakeView, "strings", strings, create=True):
            session.open(OPEN["params"])
            self.assertEqual(len(session.functions()), 2)
            strings.assert_not_called()
            self.assertEqual(len(session.strings({"address": "0x3010"})), 1)
            self.assertEqual(session.health()["string_count"], 2)
            strings.assert_called_once_with()
            session.close()

            strings.reset_mock()
            strings.return_value = []
            session.open(OPEN["params"])
            strings.assert_not_called()
            self.assertEqual(session.health()["string_count"], 0)
            self.assertEqual(session.health()["string_count"], 0)
            strings.assert_called_once_with()
            session.close()

    def test_requests_before_open_and_unknown_operations_fail_closed(self):
        _code, frames, _bn = run(
            [{"id": 1, "op": "functions"}, {"id": 2, "op": "bogus"}, "not an object", {"id": 4}]
        )
        self.assertEqual(frames[1]["error"]["code"], "not_open")
        self.assertEqual(frames[2]["error"]["code"], "unknown_operation")
        self.assertEqual(frames[3]["error"]["code"], "invalid_request")
        self.assertEqual(frames[4]["error"]["code"], "invalid_request")

    def test_functions_merge_adjacent_ranges_and_classify_default_names(self):
        _code, frames, _bn = run([OPEN, {"id": 2, "op": "functions"}])
        functions = frames[2]["result"]
        self.assertEqual([f["address"] for f in functions], ["0x1000", "0x2000"])
        main = functions[0]
        self.assertEqual(
            main["body"]["ranges"],
            [{"start": "0x1000", "end": "0x101f"}, {"start": "0x1030", "end": "0x103f"}],
        )
        self.assertEqual(main["body"]["total_bytes"], 48)
        self.assertEqual(main["body"]["span_bytes"], 64)
        self.assertEqual(main["symbol"]["source"], "user_defined")
        self.assertEqual(functions[1]["symbol"]["source"], "default")

    def test_import_callers_collect_call_code_and_data_reference_owners(self):
        view = FakeView()
        _, main = view.functions
        symbol = Symbol("emit", auto=True, type_name="ImportAddressSymbol")
        symbol.address = 0x4000
        symbol.raw_name = "__imp_emit"
        view.get_symbol_at = lambda a: symbol if a == symbol.address else None
        view.get_symbols_by_name = lambda name: [symbol] if name == symbol.short_name else []
        view.get_symbols_by_raw_name = lambda name: [symbol] if name == symbol.raw_name else []
        view._callees[0x1008] = [symbol.address, 0x5000]
        view.get_callers = lambda a: [Site(0x1008, main)] if a in (0x4000, 0x5000) else []
        view._code_refs[symbol.address] = [Site(0x1008, main), Site(0x1004)]
        view._data_refs[symbol.address] = [0x2004, 0x1004, 0x9000]
        requests = [{"procedure": "main", "facets": ["callees"]}]
        requests.extend(
            {"procedure": name, "facets": ["callers"]}
            for name in ("0x4000", "emit", "__imp_emit", "0x5000", "0x9999", "missing")
        )
        requests.append({"procedure": "emit", "facets": ["assembly"]})
        _, frames, _ = run(
            [OPEN] + [{"id": i, "op": "function", "params": p} for i, p in enumerate(requests, 2)],
            lambda path: view,
        )
        _, imported, address = [e["target"] for e in frames[2]["result"]["callees"]["resolved"]]
        for frame in frames[3:6]:
            self.assertTrue(frame["ok"], frame)
            self.assertEqual(frame["result"]["target"], imported)
            self.assertEqual(
                [(c["procedure"]["address"], c["sites"]) for c in frame["result"]["callers"]],
                [("0x1000", ["0x1004", "0x1008"]), ("0x2000", ["0x2004"])],
            )
        self.assertEqual(frames[6]["result"]["target"], address)
        self.assertEqual(frames[6]["result"]["callers"][0]["sites"], ["0x1008"])
        for frame in frames[7:10]:
            self.assertEqual(frame["error"]["code"], "function_not_found")

    def test_import_name_ambiguity_requires_an_address_and_unused_import_has_no_callers(self):
        view = FakeView()
        symbols = [Symbol("emit", auto=True, type_name="ImportAddressSymbol") for _ in range(2)]
        symbols[0].address, symbols[1].address = 0x5000, 0x4000
        view.get_symbols_by_name = lambda name: symbols
        view.get_symbols_by_raw_name = lambda name: symbols
        view.get_symbol_at = lambda a: symbols[1]
        _, frames, _ = run(
            [
                OPEN,
                {"id": 2, "op": "function", "params": {"procedure": "emit", "facets": ["callers"]}},
                {
                    "id": 3,
                    "op": "function",
                    "params": {"procedure": "0x4000", "facets": ["callers"]},
                },
            ],
            lambda path: view,
        )
        self.assertEqual(frames[2]["error"]["code"], "function_ambiguous")
        self.assertEqual(frames[2]["error"]["details"]["candidates"], ["0x4000", "0x5000"])
        self.assertEqual(frames[3]["result"]["callers"], [])

    def test_function_facets_are_served_only_when_requested(self):
        facets = [
            "pseudocode",
            "assembly",
            "callers",
            "callees",
            "blocks",
            "locals",
            "references",
            "strings_names",
        ]
        _code, frames, _bn = run(
            [
                OPEN,
                {"id": 2, "op": "function", "params": {"procedure": "main", "facets": facets}},
                {"id": 3, "op": "function", "params": {"procedure": "0x2000", "facets": []}},
                {"id": 4, "op": "function", "params": {"procedure": "missing", "facets": []}},
                {"id": 5, "op": "function", "params": {"procedure": "main", "facets": ["nope"]}},
            ]
        )
        main = frames[2]["result"]
        self.assertEqual(main["signature"], "int32_t main()")
        self.assertEqual(main["pseudocode"], ["  int32_t main()", "{", "    return 0;", "}"])
        self.assertEqual([i["address"] for i in main["assembly"]], ["0x1000", "0x1004"])
        self.assertEqual(main["callees"]["resolved"][0]["target"]["procedure"]["address"], "0x2000")
        self.assertEqual(main["callees"]["unresolved_sites"], ["0x1008"])
        self.assertEqual(
            main["locals"],
            [
                {
                    "name": "var_8",
                    "type": "int32_t",
                    "source_type": "StackVariableSourceType",
                    "storage": -8,
                }
            ],
        )
        self.assertEqual(
            [(e["category"], e["target"]) for e in main["outgoing_references"]],
            [("call", "0x2000"), ("data", "0x3000")],
        )
        target_id = main["outgoing_references"][0]["target_function"]
        self.assertEqual(main["reference_functions"][target_id]["address"], "0x2000")
        self.assertIsNone(main["outgoing_references"][1]["target_function"])
        self.assertEqual(main["referenced_strings"][0]["source_address"], "0x1004")
        self.assertEqual(main["referenced_strings"][0]["value"], "hello")
        self.assertEqual(set(frames[3]["result"]), {"procedure"})
        self.assertEqual(frames[4]["error"]["code"], "function_not_found")
        self.assertEqual(frames[5]["error"]["code"], "invalid_request")

    def test_silent_replacement_and_literal_replacement_have_distinct_evidence(self):
        view = FakeView()
        damaged = b"A\xffB"
        display = damaged.decode("utf-8", errors="replace")
        view.strings = [
            StringRef(0x3000, display, "Utf8String", damaged),
            StringRef(0x3010, display, "Utf8String"),
            StringRef(0x3020, "wide", "Utf32String", "wide".encode("utf-32")),
            StringRef(0x3030, "unknown", "OtherString", b"\xf2"),
        ]
        _, frames, _ = run(
            [
                OPEN,
                {"id": 2, "op": "strings"},
                {
                    "id": 3,
                    "op": "function",
                    "params": {"procedure": "main", "facets": ["strings_names"]},
                },
            ],
            lambda _: view,
        )
        invalid, valid, wide, unknown = frames[2]["result"]
        self.assertEqual(invalid["value"], damaged.decode("latin-1"))
        self.assertEqual(invalid["byte_length"], 3)
        self.assertIn("decoding_failure", invalid)
        self.assertEqual(valid["value"], display)
        self.assertEqual(valid["byte_length"], 5)
        self.assertNotIn("decoding_failure", valid)
        self.assertEqual(wide["value"], "wide")
        self.assertNotIn("decoding_failure", wide)
        self.assertEqual(unknown["value"], "ò")
        self.assertIsNone(unknown["encoding"])
        self.assertIn("decoding_failure", unknown)
        self.assertEqual(
            frames[3]["result"]["referenced_strings"][0],
            {**invalid, "source_address": "0x1004"},
        )

    def test_wide_strings_follow_bom_then_view_order_in_inventory_and_references(self):
        text = "AΩ\U0001f680"
        for bits in (16, 32):
            kind = f"Utf{bits}String"
            for order, suffix in (("BigEndian", "be"), ("LittleEndian", "le")):
                encoding = f"utf-{bits}-{suffix}"
                opposite = "LittleEndian" if suffix == "be" else "BigEndian"
                for target, marked in ((order, False), (opposite, True), (None, True)):
                    with self.subTest(encoding=encoding, target=target, marked=marked):
                        view = FakeView()
                        if target is None:
                            del view.endianness
                        else:
                            view.endianness = Enum(target)
                        raw = (("\ufeff" if marked else "") + text).encode(encoding)
                        view.strings = [StringRef(0x3000, text, kind, raw)]
                        _, frames, _ = run(
                            [
                                OPEN,
                                {"id": 2, "op": "strings"},
                                {
                                    "id": 3,
                                    "op": "function",
                                    "params": {"procedure": "main", "facets": ["strings_names"]},
                                },
                            ],
                            lambda _: view,
                        )
                        self.assertTrue(frames[1]["ok"], frames[1])
                        item = frames[2]["result"][0]
                        self.assertEqual(item["value"], text)
                        self.assertEqual(item["encoding"], encoding)
                        self.assertEqual(item["byte_order_source"], "bom" if marked else "view")
                        self.assertEqual(item["byte_length"], len(raw))
                        self.assertNotIn("decoding_failure", item)
                        self.assertEqual(
                            frames[3]["result"]["referenced_strings"],
                            [{**item, "source_address": "0x1004"}],
                        )

    def test_wide_strings_with_no_order_or_malformed_units_retain_every_byte(self):
        for order, raw in (("Unknown", b"\x00A"), (None, b"\x00A"), ("BigEndian", b"\xfe\xffA")):
            with self.subTest(order=order):
                view = FakeView()
                if order is None:
                    del view.endianness
                else:
                    view.endianness = Enum(order)
                view.strings = [StringRef(0x3000, "A", "Utf16String", raw)]
                _, frames, _ = run([OPEN, {"id": 2, "op": "strings"}], lambda _: view)
                self.assertTrue(frames[1]["ok"], frames[1])
                item = frames[2]["result"][0]
                self.assertEqual(item["value"], raw.decode("latin-1"))
                self.assertEqual(item["byte_length"], len(raw))
                self.assertIn("decoding_failure", item)
                self.assertEqual(item["encoding"], "utf-16-be" if order == "BigEndian" else "utf-16")
                self.assertEqual(item.get("byte_order_source"), "bom" if order == "BigEndian" else None)

    def test_detected_length_must_match_the_bytes_returned_by_the_view(self):
        view = FakeView()
        view.strings[0].raw = b"he"
        _, frames, _ = run(
            [OPEN, {"id": 2, "op": "strings"}, {"id": 3, "op": "health"}],
            lambda _: view,
        )
        self.assertFalse(frames[2]["ok"])
        self.assertEqual(frames[2]["error"]["code"], "incomplete_string")
        self.assertEqual(frames[2]["error"]["details"]["expected_bytes"], 5)
        self.assertEqual(frames[2]["error"]["details"]["observed_bytes"], 2)
        self.assertNotIn("result", frames[2])
        self.assertTrue(frames[3]["result"]["open"])

    def test_strings_xrefs_and_containment_use_canonical_addresses(self):
        _code, frames, _bn = run(
            [
                OPEN,
                {"id": 2, "op": "strings", "params": {"address": "0x3010"}},
                {"id": 3, "op": "xrefs", "params": {"address": "0x2000"}},
                {"id": 4, "op": "containing", "params": {"address": "0x1034"}},
                {"id": 5, "op": "containing", "params": {"address": "0x5000"}},
                {"id": 6, "op": "xrefs", "params": {"address": "2000"}},
            ]
        )
        self.assertEqual(
            frames[2]["result"],
            [
                {
                    "address": "0x3010",
                    "type": "Utf16String",
                    "encoding": "utf-16-le",
                    "byte_order_source": "bom",
                    "byte_length": 10,
                    "value": "wide",
                }
            ],
        )
        self.assertEqual(
            frames[3]["result"],
            {
                "address": "0x2000",
                "code": [{"address": "0x1004", "function": "0x1000"}],
                "data": [],
            },
        )
        self.assertEqual(frames[4]["result"]["functions"][0]["address"], "0x1000")
        self.assertEqual(
            frames[5]["result"], {"address": "0x5000", "in_segment": False, "functions": []}
        )
        self.assertEqual(frames[6]["error"]["code"], "invalid_address")

    def test_callees_are_scoped_to_the_selected_function(self):
        view = FakeView()
        main = view.get_function_at(0x1000)
        view.get_callees = lambda address, function=None: [0x2000] if function is main else [0x8000]
        query = {"op": "function", "id": 2, "params": {"procedure": "main", "facets": ["callees"]}}
        _, frames, _ = run([OPEN, query], lambda _: view)
        resolved = frames[2]["result"]["callees"]["resolved"]
        self.assertEqual(resolved[0]["target"]["kind"], "function")
        self.assertEqual(resolved[0]["target"]["procedure"]["address"], "0x2000")

    def test_reference_owners_are_sent_once_and_expansion_is_bounded(self):
        view = FakeView()
        main = view.get_function_at(0x1000)
        main.instructions = [([], 0x1000 + i) for i in range(16)]
        view.get_code_refs_from = lambda address, function: [0x2000]
        view.get_data_refs_from = lambda address: []
        query = {
            "op": "function",
            "id": 2,
            "params": {"procedure": "main", "facets": ["references"]},
        }
        _, frames, _ = run(
            [OPEN, query, {**query, "id": 3, "max_reply_bytes": 6000}], lambda _: view
        )
        data = frames[2]["result"]
        self.assertEqual(len(data["reference_functions"]), 2)
        self.assertEqual(len(data["outgoing_references"]), 16)
        self.assertLess(len(json.dumps(data)), 6000)
        self.assertEqual(frames[3]["error"]["code"], "reply_limit")

    def test_call_edges_require_the_resolved_target_in_both_directions(self):
        view = FakeView()
        helper, main = view.functions
        main.instructions = [([], 0x1004), ([], 0x1008)]
        view.get_code_refs_from = lambda address, function: (
            [0x2000, 0x2004] if address == 0x1004 else [0x2000]
        )
        view._code_refs[0x1000] = [Site(0x2000, helper), Site(0x2004, helper), Site(0x7000)]
        lookups = []

        def targets(address, function):
            lookups.append((address, function.start))
            if function == helper and address == 0x2000:
                return [0x1000]
            return view._callees.get(address, [])

        view.get_callees = targets
        query = {
            "op": "function",
            "id": 2,
            "params": {"procedure": "main", "facets": ["callees", "references"]},
        }
        _, frames, _ = run([OPEN, query, {**query, "id": 3}], lambda _: view)
        result = frames[2]["result"]
        self.assertEqual(frames[3]["result"], result)
        for direction, expected in (
            (
                "outgoing",
                [
                    ("0x1004", "0x2000", "call"),
                    ("0x1004", "0x2004", "code"),
                    ("0x1008", "0x2000", "code"),
                ],
            ),
            (
                "incoming",
                [
                    ("0x2000", "0x1000", "call"),
                    ("0x2004", "0x1000", "code"),
                    ("0x7000", "0x1000", "code"),
                ],
            ),
        ):
            self.assertEqual(
                [
                    (e["source"], e["target"], e["category"])
                    for e in result[direction + "_references"]
                    if e["category"] != "data"
                ],
                expected,
            )
        self.assertCountEqual(
            lookups,
            [(0x1004, 0x1000), (0x1008, 0x1000), (0x2000, 0x2000), (0x2004, 0x2000)] * 2,
        )

    def test_function_references_keep_recursive_calls_but_skip_internal_branches(self):
        class RecursiveView(FakeView):
            def __init__(self):
                super().__init__()
                main = self.get_function_at(0x1000)
                self._callees[0x1004] = [0x1000]
                self.queries = []
                self._code_refs[0x1000] = [Site(0x1004, main), Site(0x1000, main)]

            def get_code_refs_from(self, address, function=None):
                return [0x1000] if address in (0x1000, 0x1004) else []

            def get_callees(self, address, function=None):
                self.queries.append(address)
                return super().get_callees(address, function)

        view = RecursiveView()
        _code, frames, _bn = run(
            [
                OPEN,
                {
                    "id": 2,
                    "op": "function",
                    "params": {"procedure": "main", "facets": ["callees", "references"]},
                },
            ],
            lambda path: view,
        )
        self.assertEqual(sorted(view.queries), [0x1004, 0x1008])
        main = frames[2]["result"]
        self.assertEqual(main["callees"]["resolved"][0]["sites"], ["0x1004"])
        for key in ("incoming_references", "outgoing_references"):
            self.assertEqual(
                [
                    (edge["source"], edge["target"], edge["category"])
                    for edge in main[key]
                    if edge["target"] == "0x1000"
                ],
                [("0x1004", "0x1000", "call")],
            )


if __name__ == "__main__":
    unittest.main()
