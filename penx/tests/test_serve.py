"""`penx serve`: Pen's MCP execute/save/get_app_state on one document, and harness.py `run` against it."""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
        text = self.s.app_state()
        self.assertIn(f"- Currently active canvas editor URI: `{self.s.uri}`", text)
        self.assertIn("- Pages: `page1`: Page 1 [active]", text)
        self.assertIn("- Top-level nodes of the active page: `button` (frame): Button [user visible], "
                      "`screen` (frame): Screen [user visible], `memo` (note): memo [user visible]", text)
        self.assertIn("- Reusable components: 1", text)
        self.assertTrue(text.endswith("## Capabilities\n- Generate: unavailable. Create images with your own tools "
                                      "instead."))
        if LIVE_STATE.is_file():  # same headings and bullet labels as Pen's own answer, in order
            pen = json.loads(LIVE_STATE.read_text(encoding="utf-8"))["result"]["content"][0]["text"]
            labels = lambda t: re.findall(r"^(#+ .*|- [^:`]+:)", t, re.M)  # noqa: E731
            browser = {"## Browser Sidebar", "- To drive a canvas browser directly, pass its node id as \"nodeId\" on every browser tool call."}
            pen_labels = [x for x in labels(pen) if x not in browser and not x.startswith("- The browser")]
            self.assertEqual(labels(text)[:6], pen_labels[:6])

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

    def test_export_html(self):
        r = self.run_js('Export(["screen"],"html-css","out/screen.html")')
        self.assertFalse(r.is_error, r.text)
        out = Path(self.tmp.name) / "out" / "screen.html"
        self.assertIn('data-pencil-id="screen"', out.read_text(encoding="utf-8"))
        pdf = self.run_js('Export(["screen"],"pdf","x")')
        self.assertTrue(pdf.is_error)
        self.assertIn("penx cannot export 'pdf'", pdf.text)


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
            self.assertEqual(replies[1]["result"]["tools"], TOOLS["tools"])
            self.assertEqual([t["name"] for t in TOOLS["tools"]], ["execute", "get_app_state", "save"])
            self.assertIn("# Current App State", replies[2]["result"]["content"][0]["text"])
            self.assertEqual(replies[3]["error"]["code"], -32601)


@unittest.skipUnless(HAS_PLAYWRIGHT and HARNESS.is_file(), "needs playwright and the inspection harness")
class HarnessRun(unittest.TestCase):
    def test_run_against_penx_serve(self):
        server = scripted_model.start()
        try:
            with tempfile.TemporaryDirectory() as d:
                p = Path(d) / "doc.pen"
                shutil.copy(VALID, p)
                r = subprocess.run([sys.executable, "-E", "-s", "-X", "utf8", str(HARNESS), "run", "--port",
                                    str(server.server_address[1]), "--backend", sys.executable, "-E", "-s", "-m",
                                    "penx", "serve", str(p)], cwd=ROOT, env=_env(), capture_output=True, text=True,
                                   encoding="utf-8", timeout=300)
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
        finally:
            server.shutdown()

    def test_fixture_modes_unchanged(self):
        r = subprocess.run([sys.executable, "-E", "-s", str(HARNESS), "verify"], capture_output=True, text=True,
                           encoding="utf-8", timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(all(v for v in json.loads(r.stdout).values() if isinstance(v, bool)))


if __name__ == "__main__":
    unittest.main()
