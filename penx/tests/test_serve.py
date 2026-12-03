"""`penx serve`: Pen's MCP execute/save/get_app_state on one document, and harness.py `run` against it."""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from penx.serve import serve
from penx.tools.app import App
from penx.tools.execute import TOOLS, Runtime, Session

from . import scripted_model
from .helpers import VALID

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT.parent / ".cache" / "pen-inspection-20261201-075018" / "results"
HARNESS = RESULTS / "generalization" / "harness" / "harness.py"
LIVE_STATE = RESULTS / "live" / "default-get_app_state.json"


def _env() -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    env["PYTHONPATH"] = str(ROOT)
    return env


class _Doc(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "doc.pen"
        shutil.copy(VALID, self.path)
        self.s = Session(self.path, Runtime(timeout=3))

    def tearDown(self):
        self.s.close()
        self.tmp.cleanup()

    def run_js(self, code, **kw):
        return self.s.execute({"uri": self.s.uri, "input": code, **kw})


class AppStateAndSave(_Doc):
    def test_app_state_follows_pens_template(self):
        app = App(runtime=self.s.runtime)
        app.session = self.s
        text = app.app_state()
        self.assertIn(f"- Currently active canvas editor URI: `{self.s.uri}`", text)
        self.assertIn("- Pages: `page1`: Page 1 [active]", text)
        self.assertIn("- Top-level nodes of the active page: `button` (frame): Button [user visible], "
                      "`screen` (frame): Screen [user visible], `memo` (note): memo [user visible]", text)
        self.assertIn("- Reusable components: 1", text)
        if LIVE_STATE.is_file():  # Pen's own answer, byte for byte outside the document-specific values
            pen = json.loads(LIVE_STATE.read_text(encoding="utf-8"))["result"]["content"][0]["text"]
            values = lambda t: re.sub(r"^(- (?:Currently active canvas editor URI|Pages|Top-level nodes of the "  # noqa: E731
                                      r"active page|Reusable components)): .*$", r"\1: …", t, flags=re.M)
            self.assertEqual(values(text), values(pen))

    def test_save_writes_only_when_changed(self):
        before = self.path.read_bytes()
        self.assertEqual(self.s.save({"uri": self.s.uri}).text, "Saved the document.")
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [self.path])
        self.s.doc["children"][0]["name"] = "Renamed"
        self.s.dirty = True
        self.s.save({"uri": self.s.uri})
        self.assertEqual((Path(self.tmp.name) / "doc.pen.bak-1").read_bytes(), before)
        self.assertIn('"name": "Renamed"', self.path.read_text(encoding="utf-8"))

    def test_other_uri_is_refused(self):
        r = self.s.call("save", {"uri": "file:///elsewhere.pen"})
        self.assertTrue(r.is_error)
        self.assertIn("not file:///elsewhere.pen", r.text)

    def test_input_checks_need_no_browser(self):
        cases = [({}, "Nothing to execute"), ({"editId": "x"}, "`editId` requires `edits`"),
                 ({"edits": [{"find": "a", "replace": "b"}]}, "`editId` is required"),
                 ({"editId": "zz", "edits": [{"find": "a", "replace": "b"}]}, "Unknown editId 'zz'"),
                 ({"input": "x", "editId": "zz", "edits": [{"find": "a", "replace": "b"}]}, "not both")]
        for args, text in cases:
            with self.subTest(args):
                r = self.s.execute({"uri": self.s.uri, **args})
                self.assertTrue(r.is_error)
                self.assertIn(text, r.text)
        self.assertIsNone(self.s.runtime._page)


LAYOUT_DOC = {"version": "2.10", "children": [{"type": "page", "id": "pg", "name": "P", "children": [
    {"type": "frame", "id": "row", "x": 10, "y": 20, "layout": "horizontal", "gap": 10, "padding": [5, 8],
     "justifyContent": "center", "alignItems": "center", "width": 300, "children": [
         {"type": "rectangle", "id": "a", "width": 40, "height": 30},
         {"type": "rectangle", "id": "b", "width": "fill_container", "height": 10},
         {"type": "rectangle", "id": "c", "x": 290, "y": 0, "width": 50, "height": 50, "layoutPosition": "absolute"}]},
    {"type": "frame", "id": "col", "x": 400, "y": 0, "layout": "vertical", "gap": 4, "width": 100,
     "height": "fit_content", "padding": 6, "children": [
         {"type": "rectangle", "id": "d", "width": "fill_container", "height": 20},
         {"type": "rectangle", "id": "e", "width": 30, "height": 20, "rotation": 90}]},
    {"type": "frame", "id": "free", "x": 0, "y": 200, "layout": "none", "width": 50, "height": 50,
     "children": [{"type": "rectangle", "id": "out", "x": 60, "y": 0, "width": 10, "height": 10}]}]}]}


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright is not installed for this Python")
class Layout(unittest.TestCase):
    """Get's ctx.bounds/ctx.problems and FindEmptySpace read the port of Pen's layout pass."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        path = Path(self.tmp.name) / "layout.pen"
        path.write_text(json.dumps(LAYOUT_DOC), encoding="utf-8")
        self.s = Session(path, Runtime(timeout=5))

    def tearDown(self):
        self.s.close()
        self.tmp.cleanup()

    def printed(self, code):
        r = self.s.execute({"uri": self.s.uri, "input": f"Print({code})"})
        self.assertFalse(r.is_error, r.text)
        return json.loads(r.text.split("## Print output\n")[1].strip())

    def test_bounds_and_problems(self):
        rows = self.printed('Get("pg", (n, c) => [n.id, c.bounds, c.problems ?? null])')
        got = {i: ({k: round(v, 6) for k, v in b.items()}, p) for i, b, p in rows}  # rotation leaves float noise
        box = lambda x, y, w, h: {"x": x, "y": y, "width": w, "height": h}  # noqa: E731
        self.assertEqual(got["row"], (box(10, 20, 300, 40), None))  # fit height: tallest child + padding
        self.assertEqual(got["a"], (box(8, 5, 40, 30), None))
        self.assertEqual(got["b"], (box(58, 15, 234, 10), None))  # fills 284 - 40 - gap
        self.assertEqual(got["c"], (box(290, 0, 50, 50), "partially clipped"))  # absolute: stays put
        self.assertEqual(got["col"], (box(400, 0, 100, 66), None))  # 6 + 20 + 4 + 30 + 6
        self.assertEqual(got["d"], (box(6, 6, 88, 20), None))
        self.assertEqual(got["e"], (box(6, 30, 20, 30), None))  # rotated: its transformed bounds
        self.assertEqual(got["out"], (box(60, 0, 10, 10), "fully clipped"))

    def test_find_empty_space_follows_pen(self):
        self.assertEqual(self.printed('FindEmptySpace("pg", {width: 50, height: 50, padding: 20})'),
                         {"x": 520, "y": 0, "parentId": "pg"})
        self.assertEqual(self.printed('FindEmptySpace("row", {width: 100, height: 50, padding: 10})'),
                         {"x": 510, "y": 20, "parentId": "pg"})  # next to row, then past col (400..500)
        self.assertEqual(self.printed('FindEmptySpace("a", {width: 10, height: 10, direction: "bottom"})'),
                         {"x": 8, "y": 35, "parentId": "row"})
        self.assertEqual(self.printed('FindEmptySpace("free", {width: 20, height: 20, direction: "top"})'),
                         {"x": 0, "y": 180, "parentId": "pg"})


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright is not installed for this Python")
class Execute(_Doc):
    def test_insert_reports_names_globals_and_prints(self):
        r = self.run_js('card=Insert("page1",{type:"frame",name:"Card",id:"mine",width:100,height:50})\n'
                        'Insert(card,{type:"text",name:"T",content:"hi"})\nPrint("pages", Pages())')
        self.assertFalse(r.is_error, r.text)
        card = self.s.execute({"uri": self.s.uri, "input": "Print(card)"}).text.split("## Print output\n")[1].strip()
        self.assertTrue(r.text.startswith("OK\n"))
        self.assertIn("Global variables (e.g. card) carry over to subsequent calls!", r.text)
        self.assertIn(f'- "mine": "{card}"', r.text)
        self.assertIn(f'"Card": "{card}" (= card)', r.text)
        self.assertIn('## Print output\npages [{"id":"page1","name":"Page 1"}]', r.text)
        frame = self.s.doc["children"][0]["children"][-1]
        self.assertEqual((frame["id"], frame["children"][0]["content"]), (card, "hi"))

    def test_failure_rolls_back_document_and_globals_then_edits_patch_it(self):
        before = json.dumps(self.s.doc)
        r = self.run_js('x=Insert("page1",{type:"frame",name:"A"})\nInsert("nope",{type:"frame"})')
        self.assertTrue(r.is_error)
        self.assertIn("- `Insert(\"nope\",{type:\"frame\"})`: Error: Can't find parent node 'nope'!", r.text)
        self.assertEqual(json.dumps(self.s.doc), before)
        self.assertIn("undefined", self.run_js("Print(typeof x)").text)
        edit_id = re.search(r'`editId`: "([^"]+)"', r.text).group(1)
        miss = self.s.execute({"uri": self.s.uri, "editId": edit_id, "edits": [{"find": "absent", "replace": "y"}]})
        self.assertIn(f'The failed snippet "{edit_id}" was NOT modified', miss.text)
        ok = self.s.execute({"uri": self.s.uri, "editId": edit_id, "edits": [{"find": '"nope"', "replace": "x"}]})
        self.assertFalse(ok.is_error, ok.text)
        self.assertNotIn(edit_id, self.s.failed_sources)

    def test_pen_argument_messages(self):
        for code, text in [('Update("label",{type:"text"})', "Update can't change a node's 'type' or 'ref'."),
                           ('Get()', "Reading the whole document without a visitor"),
                           ('Delete("ok/label")', "Cannot delete descendants of instances!"),
                           ('Generate("ai","screen","x")', "Generate isn't available here."),
                           ('FindEmptySpace("page1",{width:"1",height:2})', "`width` property of FindEmptySpace must be a number!"),
                           ('Insert("document",{type:"frame"})', "only pages can")]:
            with self.subTest(code):
                r = self.run_js(code)
                self.assertTrue(r.is_error, r.text)
                self.assertIn(text, r.text)
        self.assertIn("Delete skipped: node 'gone' does not exist.", self.run_js('Delete("gone")').text)

    def test_instances_variables_and_reading(self):
        r = self.run_js('Update("ok/Label",{content:"Yes"})\n'
                        'SetVariables({accent:{type:"color",value:[{value:"#000"},{value:"#fff",theme:{Mode:"Night"}}]}})\n'
                        'Get("screen",n=>n.type==="text"&&Print(n.id,n.content),{resolveInstances:true})\n'
                        'Print(Get("label",{resolveVariables:true}).fill)\nPrint(GetVariables().themes)')
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(self.s.doc["children"][0]["children"][1]["children"][0]["descendants"]["label"]["content"], "Yes")
        self.assertIn("ok/label Yes  \ncancel/label Cancel  \n#111111  \n{\"Mode\":[\"Light\",\"Dark\",\"Night\"]}", r.text)

    def test_copy_component_makes_instance_and_delete_detaches(self):
        r = self.run_js('c=Copy("button","page1",{name:"Btn2",descendants:{"Label":{content:"Z"}}})\nPrint(Get(c).type, Get(c).descendants)')
        self.assertIn('ref {"label":{"content":"Z"}}', r.text)
        r = self.run_js('Delete("button")')
        self.assertIn("turned 3 instances of 'Button' elsewhere into plain copies", r.text)
        self.assertFalse(any(n.get("type") == "ref" for n in _walk(self.s.doc)))

    def test_sandbox_has_no_network_and_stops_runaway_code(self):
        self.assertIn("undefined undefined undefined", self.run_js("Print(typeof fetch, typeof XMLHttpRequest, typeof importScripts)").text)
        r = self.run_js("while(true){}")
        self.assertIn("ran longer than 3 s", r.text)
        self.assertFalse(self.run_js('Print(Pages().length)').is_error)

    def test_screenshot_is_attached(self):
        r = self.run_js('TakeScreenshot(["screen"])')
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(len(r.images), 1)
        self.assertTrue(r.images[0].startswith(b"\x89PNG"))
        self.assertIn("Screenshots taken of nodes: screen", r.text)

    def test_cjk_wrapping_styled_runs_per_node_theme_and_single_space_between(self):
        r = self.run_js(
            'SetVariables({w:{type:"number",value:[{value:60},{value:140,theme:{Size:"Wide"}}]}})\n'
            'f=Insert("page1",{type:"frame",layout:"vertical",width:160,justifyContent:"space_between"})\n'
            't1=Insert(f,{type:"text",content:"가나다라마바사아자차카타파하",fontSize:16,lineHeight:1.5,width:80,textGrowth:"fixed-width"})\n'
            't2=Insert("page1",{type:"text",content:[{content:"Hello "},{content:"World",fontWeight:"700"}],fontSize:16})\n'
            'themed=Insert("page1",{type:"frame",theme:{Size:"Wide"},width:"$w",height:20})\n'
            'Print(JSON.stringify({'
            'b1:Get(t1,(n,c)=>c.bounds)[0],'
            'b2:Get(t2,(n,c)=>c.bounds)[0],'
            'bt:Get(themed,(n,c)=>c.bounds)[0],'
            'rv:Get(themed,{resolveVariables:true}).width'
            '}))'
        )
        self.assertFalse(r.is_error, r.text)
        out = json.loads(r.text.split("## Print output\n")[1].strip())
        self.assertGreater(out["b1"]["height"], 24)
        self.assertEqual(out["b1"]["x"], 0)
        self.assertGreater(out["b2"]["width"], 0)
        self.assertGreater(out["b2"]["height"], 0)
        self.assertEqual(out["bt"]["width"], 140)
        self.assertEqual(out["rv"], 140)

    def test_a_long_word_breaks_the_same_wherever_it_starts_a_line(self):
        text = '{type:"text",fontSize:10,lineHeight:1,width:30,textGrowth:"fixed-width",content:"%s"}'
        r = self.run_js(f'a=Insert("page1",{text % "abcdefghij"})\n'
                        f'b=Insert("page1",{text % "x abcdefghij"})\n'
                        'Print(JSON.stringify([Get(a,(n,c)=>c.bounds.height)[0],Get(b,(n,c)=>c.bounds.height)[0]]))')
        self.assertFalse(r.is_error, r.text)
        alone, after = json.loads(r.text.split("## Print output\n")[1].strip())
        self.assertGreater(alone, 10)
        self.assertEqual(after, alone + 10)

    def test_export_checks_are_pens(self):
        for code, text in [
                ('Export([],"png","x")', "First argument of Export operation must be a non-empty array of node id strings!"),
                ('Export(["screen"],"gif","x")', "Second argument of Export operation must be one of png, jpeg, webp, "
                                                 "pdf, svg, html-tailwind, html-css!"),
                ('Export(["screen"],"png","")', "Third argument of Export operation must be a non-empty output path string!"),
                ('Export(["screen"],"png","x",3)', "Fourth argument of Export operation must be an options object if provided!"),
                ('Export(["screen"],"png","x",{scale:0})', "`scale` option of Export must be a positive number if provided!"),
                ('Export(["screen"],"png","x",{quality:"9"})', "`quality` option of Export must be a number if provided!"),
                ('Export(["screen"],"png","x",{includeLayerIds:1})', "`includeLayerIds` option of Export must be a boolean if provided!"),
                ('Export(["nope"],"png","x")', "Failed to find a node with id nope"),
                ('TakeScreenshot([])', "First argument of TakeScreenshot operation must be a non-empty array of node id strings!"),
                ('TakeScreenshot("nope")', "Failed to find a node with id nope")]:
            with self.subTest(code):
                r = self.run_js(code)
                self.assertTrue(r.is_error, r.text)
                self.assertIn(text, r.text)
        r = self.run_js('p=Insert("document",{type:"page"})\nExport([p],"png","x")\nTakeScreenshot(p)')
        self.assertFalse(r.is_error, r.text)
        page = self.s.doc["children"][-1]["id"]
        self.assertIn(f"- Page '{page}' is empty, so it was not exported.\n- Page '{page}' is empty, so it has no "
                      "screenshot.", r.text)
        self.assertFalse((Path(self.tmp.name) / "x").exists())

    def test_export_images_follow_pens_paths(self):
        r = self.run_js('Print("a")\nExport(["screen","button"],"png","out/")\nPrint("b")\n'
                        'Export(["screen"],"jpeg","out",{scale:1,quality:50})\nExport(["screen","ok/label"],"pdf","out")')
        self.assertFalse(r.is_error, r.text)
        out = Path(self.tmp.name).resolve() / "out"
        shown = lambda p: "Exported " + p.as_uri()[len("file://"):].replace("%20", " ")  # noqa: E731 - Jn(uri)
        self.assertIn("## Print output\n" + "  \n".join(
            ["a", shown(out / "screen.png"), shown(out / "button.png"), "b", shown(out / "screen.jpeg"),
             shown(out / "export.pdf")]) + "\n", r.text)
        png = (out / "screen.png").read_bytes()
        screen = next(n for n in _walk(self.s.doc) if n.get("id") == "screen")
        self.assertEqual(struct.unpack(">II", png[16:24]), (screen["width"] * 2, screen["height"] * 2))
        self.assertTrue((out / "screen.jpeg").read_bytes().startswith(b"\xff\xd8\xff"))
        self.assertEqual(len(re.findall(rb"/Type\s*/Page[^s]", (out / "export.pdf").read_bytes())), 2)
        self.assertNotIn("## Exported files", r.text)

    def test_code_export_works_without_pen_app(self):
        r = self.run_js('Export(["screen"],"html-css","out/screen.html")')
        self.assertFalse(r.is_error, r.text)
        html = (Path(self.tmp.name) / "out" / "screen.html").read_text(encoding="utf-8")
        self.assertIn("<!doctype html>", html)


NESTED_DOC = {"version": "2.26", "children": [{"type": "page", "id": "pg", "name": "P", "children": [
    {"type": "frame", "id": "inner", "reusable": True, "x": 0, "y": 0, "width": 80, "height": 30,
     "layout": "horizontal", "padding": 5, "children": [
         {"type": "frame", "id": "box", "width": "fill_container", "height": 20, "layout": "none", "children": [
             {"type": "text", "id": "leaf", "content": "A"}]}]},
    {"type": "frame", "id": "outer", "reusable": True, "x": 0, "y": 100, "width": 100, "height": 40, "children": [
        {"type": "ref", "id": "in1", "ref": "inner", "descendants": {"leaf": {"content": "B"}}}]},
    {"type": "ref", "id": "o1", "ref": "outer", "x": 0, "y": 200, "descendants": {"in1/leaf": {"content": "C"}}}]}]}


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright is not installed for this Python")
class Instances(unittest.TestCase):
    """The sandbox expands instances as Pen's Pce does (render/tree.py): keys, nested overrides, layout ids."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        path = Path(self.tmp.name) / "nested.pen"
        path.write_text(json.dumps(NESTED_DOC), encoding="utf-8")
        self.s = Session(path, Runtime(timeout=5))

    def tearDown(self):
        self.s.close()
        self.tmp.cleanup()

    def printed(self, code):
        r = self.s.execute({"uri": self.s.uri, "input": f"Print(JSON.stringify({code}))"})
        self.assertFalse(r.is_error, r.text)
        return json.loads(r.text.split("## Print output\n")[1].strip())

    def test_outer_overrides_reach_nested_instances(self):
        self.assertEqual(self.printed('Get("o1/in1/leaf").content'), "C")
        self.assertEqual(self.printed('Get("in1/leaf").content'), "B")
        texts = self.printed('Get("o1", n => n.type === "text" && [n.id, n.content], {resolveInstances: true})')
        self.assertEqual([t for t in texts if t], [["o1/in1/leaf", "C"]])
        r = self.s.execute({"uri": self.s.uri, "input": 'Update("o1/in1/box/leaf", {content: "D"})'})
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(self.s.doc["children"][0]["children"][2]["descendants"], {"in1/leaf": {"content": "D"}})

    def test_nested_instances_read_as_refs_unless_resolved(self):
        # Pen's serializeNode: an instance inside an instance is a ref to its prototype node (outer's in1)
        # with the outer instance's overrides below it
        self.assertEqual(self.printed('Get("o1/in1")'), {"id": "o1/in1", "type": "ref", "ref": "in1",
                                                          "descendants": {"leaf": {"content": "C"}}})
        resolved = self.printed('Get("o1/in1", {resolveInstances: true})')
        self.assertEqual((resolved["type"], resolved["children"][0]["children"][0]["content"]), ("frame", "C"))

    def test_layout_reaches_instance_contents(self):
        # laid out: box fills inner's 80 - 2 * 5 padding (the stored numbers would give width 0)
        self.assertEqual(self.printed('Get("o1/in1/box", (n, c) => { c.skipChildren(); return c.bounds; })'),
                         [{"x": 5, "y": 5, "width": 70, "height": 20}])

    def test_layout_ids_match_the_exporter(self):
        from penx.export import _scene, layout_key
        ids = set(self.printed('Get("pg", n => n.id, {resolveInstances: true})'))

        def keys(n):
            yield layout_key(n)
            for c in n.children:
                yield from keys(c)
        self.assertEqual({k for p in _scene(self.s.doc) for k in keys(p)}, ids)

    def test_delete_detaches_with_every_override(self):
        r = self.s.execute({"uri": self.s.uri, "input": 'Delete("outer")'})
        self.assertFalse(r.is_error, r.text)
        copy = self.s.doc["children"][0]["children"][-1]
        self.assertEqual(copy["id"], "o1")
        self.assertEqual([n.get("content") for n in _walk(copy) if n.get("type") == "text"], ["C"])

    def test_failed_export_rolls_back_globals_and_export_sees_call_time_state(self):
        before = json.dumps(self.s.doc)
        blocker = Path(self.tmp.name) / "blocker"
        blocker.mkdir()
        r = self.s.execute({"uri": self.s.uri, "input": 'kept = 1\nExport(["inner"],"html-css","blocker")'})
        self.assertTrue(r.is_error)
        self.assertEqual(json.dumps(self.s.doc), before)
        self.assertEqual(self.printed("typeof kept"), "undefined")
        r = self.s.execute({"uri": self.s.uri, "input":
                            'Export(["inner"],"png","a",{scale:1})\nUpdate("inner",{width:10})'})
        self.assertFalse(r.is_error, r.text)
        png = (Path(self.tmp.name) / "a" / "inner.png").read_bytes()
        self.assertEqual(struct.unpack(">II", png[16:24])[0], 80)


def _walk(n):
    if isinstance(n, dict):
        yield n
        for c in n.get("children") or []:
            yield from _walk(c)


class Protocol(unittest.TestCase):
    def test_stdio_session(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "doc.pen"
            shutil.copy(VALID, p)
            msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_app_state", "arguments": {}}},
                    {"jsonrpc": "2.0", "id": 4, "method": "nope"}]
            r = subprocess.run([sys.executable, "-E", "-s", "-m", "penx", "serve", str(p)], cwd=ROOT, env=_env(),
                               input="\n".join(json.dumps(m) for m in msgs) + "\n", capture_output=True, text=True,
                               encoding="utf-8", timeout=60)
            replies = [json.loads(x) for x in r.stdout.splitlines()]
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual([x["id"] for x in replies], [1, 2, 3, 4])
            self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-03-26")
            listed = replies[1]["result"]["tools"]
            self.assertEqual([t["name"] for t in listed], ["execute", "get_app_state", "get_style", "read_skill", "save"])
            self.assertTrue(all(t in TOOLS["tools"] for t in listed))  # Pen's definitions, unchanged
            self.assertIn("# Current App State", replies[2]["result"]["content"][0]["text"])
            self.assertEqual(replies[3]["error"]["code"], -32601)

    def _serve(self, msgs, app):
        import io
        out, err = io.BytesIO(), io.StringIO()
        code = serve(app, io.BytesIO(("\n".join(json.dumps(m) for m in msgs) + "\n").encode()), out, err)
        return code, [json.loads(x) for x in out.getvalue().splitlines()], err.getvalue()

    def test_arguments_are_checked_against_the_advertised_schema(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "doc.pen"
            shutil.copy(VALID, p)
            call = lambda i, name, args: {"jsonrpc": "2.0", "id": i, "method": "tools/call",  # noqa: E731
                                          "params": {"name": name, "arguments": args}}
            code, replies, _ = self._serve([call(1, "execute", {"input": "Print(1)"}),
                                            call(2, "save", {"uri": 5}),
                                            call(3, "get_app_state", {})], App(p, Runtime(timeout=3)))
            self.assertEqual(code, 0)
            self.assertEqual([(r["id"], r.get("error", {}).get("code")) for r in replies], [(1, -32602), (2, -32602), (3, None)])
            self.assertIn("'uri' is required", replies[0]["error"]["message"])
            self.assertIn("arguments.uri: expected string", replies[1]["error"]["message"])
            self.assertEqual(json.loads(p.read_text(encoding="utf-8")), json.loads(VALID.read_text(encoding="utf-8")))

    def test_cancelled_requests_that_have_not_started_are_dropped_and_ping_is_answered(self):
        msgs = [{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": [1]},  # malformed: ignored
                {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": [9]}},
                {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 7, "reason": "x"}},
                {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "get_app_state", "arguments": {}}},
                {"jsonrpc": "2.0", "id": 8, "method": "ping"},
                {"jsonrpc": "2.0", "id": 9, "method": "tools/list"}]
        code, replies, _ = self._serve(msgs, App(runtime=Runtime()))
        self.assertEqual(code, 0)
        self.assertEqual(sorted(r["id"] for r in replies), [8, 9])

    def test_resources_that_do_not_close_stay_owned_and_are_reported(self):
        class Stuck:
            def __init__(self):
                self.calls, self.fail = 0, True

            def close(self):
                self.calls += 1
                if self.fail:
                    raise RuntimeError("still busy")

        rt, ctx, browser = Runtime(), Stuck(), Stuck()
        rt._release(ctx)
        rt._browser = browser
        code, _, err = self._serve([], App(runtime=rt))
        self.assertEqual(code, 1)
        self.assertIn("could not close browser context: RuntimeError: still busy", err)
        self.assertIn("could not close browser: RuntimeError: still busy", err)
        self.assertIs(rt._browser, browser)  # kept: a later close retries it
        ctx.fail = browser.fail = False
        self.assertEqual(rt.close(), [])
        self.assertEqual((ctx.calls, browser.calls, rt._browser, rt._unclosed), (3, 2, None, []))


@unittest.skipUnless(HAS_PLAYWRIGHT and HARNESS.is_file(), "needs playwright and the inspection harness")
class HarnessRun(unittest.TestCase):
    def test_run_against_penx_serve(self):
        for attempt in range(3):
            if self._run_against_penx_serve(last=attempt == 2):
                return

    def _run_against_penx_serve(self, last: bool) -> bool:
        """False when the harness lost its loopback connection to the scripted model: a local HTTP filter
        (AdGuard, on the machine these tests were written on) now and then resets connections between Python
        processes, about 1 run in 10 here; see test_preview._open. The run starts over with a fresh document."""
        server = scripted_model.start()
        try:
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "doc.pen"
                shutil.copy(VALID, p)
                r = subprocess.run([sys.executable, "-E", "-s", "-X", "utf8", str(HARNESS), "run", "--port",
                                    str(server.server_address[1]), "--backend", sys.executable, "-E", "-s", "-m",
                                    "penx", "serve", str(p)], cwd=ROOT, env=_env(), capture_output=True, text=True,
                                   encoding="utf-8", timeout=300)
                if r.returncode != 0 and not last and "ConnectionResetError" in r.stderr:
                    return False
                self.assertEqual(r.returncode, 0, r.stderr)
                messages = json.loads(r.stdout)
                tools = [m["content"] for m in messages if m["role"] == "tool"]
                self.assertIn("# Current App State", tools[0])
                self.assertIn("### Failure during operation execution", tools[1])
                self.assertTrue(tools[2].startswith("OK\n"), tools[2])
                self.assertEqual(tools[3], "Saved the document.")
                self.assertEqual(messages[-1]["content"], "OK")
                saved = p.read_text(encoding="utf-8")
                self.assertIn("Harness Card", saved)
                self.assertIn("From the harness", saved)
                self.assertTrue((Path(d) / "doc.pen.bak-1").is_file())
                offered = {t["function"]["name"]: t["function"]["parameters"] for t in server.requests[0]["tools"]}
                self.assertEqual(offered["save"]["required"], ["uri"])  # from the backend, not the null fixture schema
                return True
        finally:
            server.shutdown()
            server.server_close()

    def test_fixture_modes_unchanged(self):
        r = subprocess.run([sys.executable, "-E", "-s", str(HARNESS), "verify"], capture_output=True, text=True,
                           encoding="utf-8", timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(all(v for v in json.loads(r.stdout).values() if isinstance(v, bool)))


if __name__ == "__main__":
    unittest.main()
