"""Source-owned tests for the Hex-Rays IDA MCP query bridge.

The bridge runs inside IDA through execute_python. These tests execute it the
same way, as a script in a fresh namespace, against a small stand-in database
so reply shapes, paging and call classification are checked without IDA.
"""

import json
import os
import sys
import types
import unittest
from unittest import mock

SOURCE = os.path.join(os.path.dirname(__file__), "hexrays_queries.py")
BADADDR = 0xFFFFFFFFFFFFFFFF
XREF_FAR = 1


class Func:
    def __init__(self, start, end, name):
        self.start_ea, self.end_ea, self.name = start, end, name

    def size(self):
        return self.end_ea - self.start_ea


class StringItem:
    def __init__(self, ea, text):
        self.ea, self.text = ea, text

    def __str__(self):
        return self.text


class Xref:
    def __init__(self, frm, iscode, flow=False):
        self.frm, self.iscode, self.flow = frm, iscode, flow


FUNCS = [Func(0x1000, 0x1018, "main"), Func(0x2000, 0x2008, "helper")]
# address -> (text, is_call, code targets, data targets)
INSNS = {
    0x1000: ("push rbp", False, [], []),
    0x1004: ("call helper+4", True, [0x2004], []),
    0x1008: ("call cs:puts_ptr", True, [], [0x5000]),
    0x100C: ("call loc_3000", True, [0x3000], []),
    0x1010: ("call helper", True, [0x2000], []),
    # Inline data whose bytes decode as a call and that refers to an import.
    0x1014: ("dq offset exit", True, [], [0x5008]),
    0x2000: ("mov eax, 1", False, [], []),
    0x2004: ("retn", False, [], []),
}
DATA_HEADS = {0x1014}
IMPORTS = {0x5000: "puts", 0x5008: "exit"}
NAMES = {"main": 0x1000, "helper": 0x2000, "data_label": 0x4000}
XREFS = {0x2000: [Xref(0x1004, True), Xref(0x1ffc, True, flow=True), Xref(0x1004, True)]}
STRINGS = [(0x6000 + index, f"string {index}") for index in range(5)]
PSEUDOCODE = ["int main(void)", "{", "  helper();", "  return 0;", "}"]


def get_func(ea):
    return next((f for f in FUNCS if f.start_ea <= ea < f.end_ea), None)


def stand_ins():
    m = {name: types.ModuleType(name) for name in (
        "ida_auto", "ida_funcs", "ida_hexrays", "ida_idaapi", "ida_idp", "ida_lines",
        "ida_loader", "ida_nalt", "ida_name", "ida_segment", "ida_typeinf", "ida_ua",
        "ida_xref", "idautils", "idc",
    )}
    m["ida_auto"].auto_is_ok = lambda: True
    m["ida_auto"].auto_wait = lambda: True
    m["ida_idaapi"].BADADDR = BADADDR
    m["ida_funcs"].get_func = get_func
    m["ida_funcs"].get_func_name = lambda ea: next((f.name for f in FUNCS if f.start_ea == ea), "")
    m["ida_funcs"].get_func_qty = lambda: len(FUNCS)
    m["ida_funcs"].getn_func = lambda index: FUNCS[index]

    class DecompilationFailure(Exception):
        pass

    class Line:
        def __init__(self, line):
            self.line = line

    def decompile(ea):
        if ea != 0x1000:
            raise DecompilationFailure("decompilation failure at 0x2000")
        return types.SimpleNamespace(get_pseudocode=lambda: [Line(text) for text in PSEUDOCODE])

    m["ida_hexrays"].DecompilationFailure = DecompilationFailure
    m["ida_hexrays"].init_hexrays_plugin = lambda: True
    m["ida_hexrays"].decompile = decompile
    m["ida_lines"].tag_remove = lambda text: text
    m["ida_lines"].GENDSM_REMOVE_TAGS = 1
    m["ida_lines"].generate_disasm_line = lambda ea, flags: INSNS[ea][0]
    m["ida_loader"].PATH_TYPE_IDB = 1
    m["ida_loader"].get_path = lambda kind: "/private/input.i64"
    m["ida_nalt"].get_input_file_path = lambda: "/private/input"
    m["ida_nalt"].retrieve_input_file_sha256 = lambda: bytes.fromhex("ab" * 32)
    m["ida_nalt"].get_imagebase = lambda: 0x400000
    m["ida_nalt"].get_root_filename = lambda: "input"
    m["ida_nalt"].get_tinfo = lambda tif, ea: False
    m["ida_nalt"].get_import_module_qty = lambda: 1

    def enum_import_names(index, callback):
        for ea, name in IMPORTS.items():
            callback(ea, name, 0)

    m["ida_nalt"].enum_import_names = enum_import_names
    m["ida_name"].get_name_ea = lambda start, name: NAMES.get(name, BADADDR)
    m["ida_name"].get_name = lambda ea: {0x3000: "loc_3000"}.get(ea, "")
    segments = [types.SimpleNamespace(start_ea=0x1000, end_ea=0x3000, size=lambda: 0x2000)]
    m["ida_segment"].get_segm_qty = lambda: len(segments)
    m["ida_segment"].getnseg = lambda index: segments[index]
    m["ida_typeinf"].tinfo_t = object
    m["ida_typeinf"].GUESS_FUNC_OK = 1
    m["ida_typeinf"].guess_tinfo = lambda tif, ea: 0
    m["ida_typeinf"].func_type_data_t = object
    m["ida_ua"].insn_t = lambda: types.SimpleNamespace(ea=None)

    def decode_insn(insn, ea):
        insn.ea = ea
        return 4

    m["ida_ua"].decode_insn = decode_insn
    m["ida_idp"].is_call_insn = lambda insn: INSNS[insn.ea][1]
    m["ida_xref"].XREF_FAR = XREF_FAR
    m["idautils"].FuncItems = lambda start: [ea for ea in sorted(INSNS) if get_func(ea).start_ea == start]
    m["idautils"].CodeRefsFrom = lambda ea, flow: list(INSNS[ea][2])
    m["idautils"].DataRefsFrom = lambda ea: list(INSNS[ea][3])
    m["ida_xref"].fl_CF = 16
    m["ida_xref"].fl_CN = 17
    m["ida_xref"].fl_JN = 19
    m["ida_xref"].dr_O = 1
    m["ida_xref"].XREF_MASK = 31

    def xrefs_from(ea, flags=0):
        _, _, code_refs, data_refs = INSNS[ea]
        return [
            types.SimpleNamespace(to=target, type=m["ida_xref"].fl_CN, iscode=True)
            for target in code_refs
        ] + [
            types.SimpleNamespace(to=target, type=m["ida_xref"].dr_O, iscode=False)
            for target in data_refs
        ]

    m["idautils"].XrefsFrom = xrefs_from

    def xrefs_to(ea, flags=0):
        return [x for x in XREFS.get(ea, []) if not (flags & XREF_FAR and x.flow)]

    m["idautils"].XrefsTo = xrefs_to
    m["idautils"].Strings = lambda: [StringItem(ea, text) for ea, text in STRINGS]
    # Flags stand in for their address, so is_code can consult DATA_HEADS.
    m["idc"].get_full_flags = lambda ea: ea
    m["idc"].is_code = lambda flags: flags not in DATA_HEADS
    return m


class BridgeTest(unittest.TestCase):
    def setUp(self):
        modules = stand_ins()
        patcher = mock.patch.dict(sys.modules, modules)
        patcher.start()
        self.addCleanup(patcher.stop)
        with open(SOURCE, encoding="utf-8") as source:
            self.code = compile(source.read(), "<ida-mcp>", "exec")
        self.namespace = {}
        exec(self.code, self.namespace)

    def query(self, tool, arguments):
        # REA embeds JSON text in a Python string literal; json.dumps of a str
        # produces the same escapes JSON.stringify does for these inputs.
        line = f"_rea_query({json.dumps(tool)}, {json.dumps(json.dumps(arguments))})"
        return eval(line, self.namespace)

    def test_lookup_reports_entries_containment_and_missing_names(self):
        rows = self.query("lookup_funcs", {"queries": ["main", "0x2004", "data_label", "absent", 'a"\\\n ']})
        self.assertEqual(rows[0]["fn"], {"addr": "0x1000", "name": "main", "size": "0x18"})
        self.assertEqual(rows[1]["fn"]["addr"], "0x2000")
        self.assertEqual([row["error"] for row in rows[2:]], ["Not a function", "Not found", "Not found"])
        self.assertEqual(rows[4]["query"], 'a"\\\n ')

    def test_pages_advance_and_finish(self):
        first = self.query("decompile", {"addr": "0x1000", "offset": 0, "max_lines": 3})
        second = self.query("decompile", {"addr": "0x1000", "offset": 3, "max_lines": 3})
        self.assertEqual(first["cursor"], {"next": 3})
        self.assertEqual(second["cursor"], {"done": True})
        self.assertEqual(first["code"] + "\n" + second["code"], "\n".join(PSEUDOCODE))
        self.assertNotIn("error", first)
        functions = self.query("list_funcs", {"queries": {"offset": 1, "count": 5}})
        self.assertEqual(functions, [{"data": [{"addr": "0x2000", "name": "helper", "size": "0x8"}], "next_offset": None}])
        strings = self.query("find_regex", {"pattern": "(?s).*", "offset": 0, "limit": 4})
        self.assertEqual(strings["cursor"], {"next": 4})
        rest = self.query("find_regex", {"pattern": "(?s).*", "offset": 4, "limit": 4})
        self.assertEqual(rest, {"matches": [{"addr": "0x6004", "string": "string 4"}], "cursor": {"done": True}})

    def test_snapshot_retains_only_the_latest_enumeration(self):
        self.query("decompile", {"addr": "0x1000", "offset": 0, "max_lines": 1})
        self.query("disasm", {"addr": "0x1000", "offset": 0, "max_instructions": 1})
        self.assertEqual(list(self.namespace["_rea_pages"]), [("disasm", 0x1000)])

    def test_failures_are_explicit_rows(self):
        failed = self.query("decompile", {"addr": "0x2000", "offset": 0, "max_lines": 10})
        self.assertEqual(failed, {"code": None, "error": "decompilation failure at 0x2000", "cursor": {"done": True}})
        interior = self.query("disasm", {"addr": "0x1004", "offset": 0, "max_instructions": 10})
        self.assertEqual(interior["asm"], None)
        self.assertEqual(self.query("callees", {"addrs": ["0x1004"], "limit": 5}), [{"callees": None, "error": "Not a function"}])

    def test_callees_keep_every_direct_target(self):
        [row] = self.query("callees", {"addrs": ["0x1000"], "limit": 500})
        self.assertEqual(
            row,
            {
                "callees": [
                    {"addr": "0x2000", "name": "helper", "type": "internal"},
                    {"addr": "0x2004", "name": "helper", "type": "internal"},
                    {"addr": "0x3000", "name": "loc_3000", "type": "external"},
                    {"addr": "0x5000", "name": "puts", "type": "external"},
                ],
                "more": False,
            },
        )
        [capped] = self.query("callees", {"addrs": ["0x1000"], "limit": 1})
        self.assertTrue(capped["more"])
        self.assertEqual(len(capped["callees"]), 1)

    def test_callees_lazily_enumerates_imports_only_when_external_targets_occur(self):
        FUNCS.append(Func(0x2800, 0x2808, "internal_only"))
        INSNS[0x2800] = ("call helper", True, [0x2000], [])
        self.addCleanup(lambda: (FUNCS.pop(), INSNS.pop(0x2800, None)))

        original_enum = sys.modules["ida_nalt"].enum_import_names
        enum_calls = []

        def tracked_enum(index, callback):
            enum_calls.append(index)
            return original_enum(index, callback)

        sys.modules["ida_nalt"].enum_import_names = tracked_enum

        [internal_row] = self.query("callees", {"addrs": ["0x2800"], "limit": 500})
        self.assertEqual(
            internal_row,
            {"callees": [{"addr": "0x2000", "name": "helper", "type": "internal"}], "more": False},
        )
        self.assertEqual(enum_calls, [])

        batch_rows = self.query("callees", {"addrs": ["0x2800", "0x1000", "0x1000"], "limit": 500})
        self.assertEqual(len(batch_rows), 3)
        self.assertEqual(enum_calls, [0])
        self.assertIn(
            {"addr": "0x5000", "name": "puts", "type": "external"},
            batch_rows[1]["callees"],
        )
        self.assertEqual(batch_rows[1], batch_rows[2])
        self.query("callees", {"addrs": ["0x1000"], "limit": 500})
        self.assertEqual(enum_calls, [0])

    def test_list_funcs_filter_and_string_at(self):
        filtered = self.query("list_funcs", {"queries": {"offset": 0, "count": 10, "filter": "help"}})
        self.assertEqual(
            filtered,
            [{"data": [{"addr": "0x2000", "name": "helper", "size": "0x8"}], "next_offset": None}],
        )
        found = self.query("string_at", {"addr": "0x6002"})
        self.assertEqual(found, {"matches": [{"addr": "0x6002", "string": "string 2"}], "cursor": {"done": True}})
        missing = self.query("string_at", {"addr": "0x9999"})
        self.assertEqual(missing, {"matches": [], "cursor": {"done": True}})

    def test_callgraph_reports_function_entries_only(self):
        [row] = self.query("callgraph", {"roots": ["0x1000"], "max_depth": 0})
        # Interior, non-function and import targets are not graph edges.
        self.assertEqual(row["edges"], [{"from": "0x1000", "to": "0x2000", "type": "call"}])
        FUNCS.extend([Func(0x4000, 0x4008, "referenced_data"), Func(0x4100, 0x4108, "jump_target")])
        self.addCleanup(lambda: FUNCS.__delitem__(slice(-2, None)))
        xrefs_from = sys.modules["idautils"].XrefsFrom
        code_refs_from = sys.modules["idautils"].CodeRefsFrom
        data_refs_from = sys.modules["idautils"].DataRefsFrom
        sys.modules["idautils"].CodeRefsFrom = lambda ea, flow: (
            code_refs_from(ea, flow) + ([0x4100] if ea == 0x1010 else [])
        )
        sys.modules["idautils"].DataRefsFrom = lambda ea: (
            data_refs_from(ea) + ([0x4000] if ea == 0x1010 else [])
        )

        def mixed_xrefs(ea, flags):
            refs = xrefs_from(ea, flags)
            if ea == 0x1010:
                refs.extend([
                    types.SimpleNamespace(to=0x4000, type=sys.modules["ida_xref"].dr_O, iscode=False),
                    types.SimpleNamespace(to=0x4100, type=sys.modules["ida_xref"].fl_JN, iscode=True),
                ])
            return refs

        sys.modules["idautils"].XrefsFrom = mixed_xrefs
        [mixed] = self.query("callgraph", {"roots": ["0x1000"], "max_depth": 0})
        self.assertEqual(mixed["edges"], row["edges"])
        with self.assertRaises(ValueError):
            self.query("callgraph", {"roots": ["0x1000"], "max_depth": 1})

    def test_xrefs_exclude_ordinary_flow_and_duplicates(self):
        [row] = self.query("xrefs_to", {"addrs": ["0x2000"], "limit": 1000})
        self.assertEqual(
            row,
            {"xrefs": [{"addr": "0x1004", "type": "code", "fn": {"addr": "0x1000", "name": "main", "size": "0x18"}}], "more": False},
        )

    def test_health_drains_analysis_queued_by_decompilation(self):
        auto = sys.modules["ida_auto"]
        hexrays = sys.modules["ida_hexrays"]
        decompile = hexrays.decompile
        ready = True

        def decompile_and_enqueue(ea):
            nonlocal ready
            ready = False
            return decompile(ea)

        def wait():
            nonlocal ready
            ready = True
            return True

        hexrays.decompile = decompile_and_enqueue
        auto.auto_is_ok = lambda: ready
        auto.auto_wait = mock.Mock(side_effect=wait)

        self.assertTrue(self.query("server_health", {})["auto_analysis_ready"])
        auto.auto_wait.assert_not_called()
        result = self.query("decompile", {"addr": "0x1000", "offset": 0, "max_lines": 10})
        self.assertNotIn("error", result)
        self.assertFalse(ready)
        self.assertTrue(self.query("server_health", {})["auto_analysis_ready"])
        self.assertTrue(self.query("server_health", {})["auto_analysis_ready"])
        auto.auto_wait.assert_called_once_with()

    def test_health_drains_each_queue_left_by_repeated_decompilation(self):
        auto = sys.modules["ida_auto"]
        hexrays = sys.modules["ida_hexrays"]
        decompile = hexrays.decompile
        pending = 0

        def decompile_and_enqueue(ea):
            nonlocal pending
            pending += 1
            return decompile(ea)

        def wait():
            nonlocal pending
            pending = 0
            return True

        hexrays.decompile = decompile_and_enqueue
        auto.auto_is_ok = lambda: pending == 0
        auto.auto_wait = mock.Mock(side_effect=wait)

        for rounds in range(1, 4):
            with self.subTest(rounds=rounds):
                for _ in range(rounds):
                    result = self.query("decompile", {"addr": "0x1000", "offset": 0, "max_lines": 10})
                    self.assertNotIn("error", result)
                self.assertEqual(pending, rounds)
                health = self.query("server_health", {})
                self.assertTrue(health["auto_analysis_ready"])
                self.assertEqual(pending, 0)
                self.assertEqual(auto.auto_wait.call_count, rounds)
        self.assertTrue(self.query("server_health", {})["auto_analysis_ready"])
        self.assertEqual(auto.auto_wait.call_count, 3)

    def test_health_propagates_an_interrupted_wait(self):
        auto = sys.modules["ida_auto"]
        auto.auto_is_ok = mock.Mock(return_value=False)
        auto.auto_wait = mock.Mock(side_effect=KeyboardInterrupt)
        with self.assertRaises(KeyboardInterrupt):
            self.query("server_health", {})
        auto.auto_wait.assert_called_once_with()

    def test_health_reports_cancelled_or_incomplete_autoanalysis(self):
        auto = sys.modules["ida_auto"]
        for completed, queue_empty in ((False, True), (True, False)):
            with self.subTest(completed=completed, queue_empty=queue_empty):
                auto.auto_is_ok = mock.Mock(return_value=False)

                def wait():
                    auto.auto_is_ok.return_value = queue_empty
                    return completed

                auto.auto_wait = mock.Mock(side_effect=wait)
                self.assertFalse(self.query("server_health", {})["auto_analysis_ready"])
                auto.auto_wait.assert_called_once_with()

    def test_health_and_survey_shapes(self):
        self.assertEqual(
            self.query("server_health", {}),
            {
                "status": "ok",
                "input_path": "/private/input",
                "input_sha256": "ab" * 32,
                "idb_path": "/private/input.i64",
                "imagebase": "0x400000",
                "auto_analysis_ready": True,
                "module": "input",
            },
        )
        # A database that recorded no input hash reports none, not an empty digest.
        sys.modules["ida_nalt"].retrieve_input_file_sha256 = lambda: None
        self.assertIsNone(self.query("server_health", {})["input_sha256"])
        survey = self.query("survey_binary", {"detail_level": "minimal"})
        self.assertEqual(survey["segments"], [{"start": "0x1000", "end": "0x3000", "size": "0x2000"}])
        self.assertEqual(survey["statistics"], {"total_segments": 1})

    def test_find_regex_matches_pushed_down_unicode_fold_literals(self):
        extra = STRINGS + [
            (0x7000, "中文菜单"),
            (0x7001, "Warfare/Storage/Read-Write"),
            (0x7002, "warfare/\u017ftoragE/read-write"),
            (0x7003, "\u212aelvin"),
        ]
        sys.modules["idautils"].Strings = lambda: [StringItem(ea, text) for ea, text in extra]
        storage = self.query(
            "find_regex",
            {
                "pattern": "[wW][aA][rR][fF][aA][rR][eE]/(?:[sS]|\u017f)[tT][oO][rR][aA][gG][eE]/[rR][eE][aA][dD]-[wW][rR][iI][tT][eE]",
                "offset": 0,
                "limit": 100,
            },
        )
        self.assertEqual(
            storage,
            {
                "matches": [
                    {"addr": "0x7001", "string": "Warfare/Storage/Read-Write"},
                    {"addr": "0x7002", "string": "warfare/\u017ftoragE/read-write"},
                ],
                "cursor": {"done": True},
            },
        )
        kelvin = self.query(
            "find_regex",
            {"pattern": "(?:[kK]|\u212a)[eE][lL][vV][iI][nN]", "offset": 0, "limit": 100},
        )
        self.assertEqual(
            kelvin,
            {"matches": [{"addr": "0x7003", "string": "\u212aelvin"}], "cursor": {"done": True}},
        )


if __name__ == "__main__":
    unittest.main()
