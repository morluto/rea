"""Pen's read_skill, start_task, get_style and open_canvas in `penx serve`, and reading Pen's app files.

Pen's own answers (results/live/*.json) are the reference where they were recorded. The app files come
from the inspection snapshot ZIP (the same files as the installed app.asar), so these tests need it.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import struct
import tempfile
import unittest
from pathlib import Path

from penx import pen
from penx.tools.app import App, create_document_in_folder, document_file_name, empty_document
from penx.tools.execute import Runtime

from .helpers import VALID

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
ROOT = Path(__file__).resolve().parents[1]
RESULTS = ROOT.parent / ".cache" / "pen-inspection-20261201-075018" / "results"
SNAPSHOT = RESULTS / "extracted-snapshot.zip"


def live_text(name: str) -> str:
    return json.loads((RESULTS / "live" / name).read_text(encoding="utf-8"))["result"]["content"][0]["text"]


def make_asar(folder: Path, files: dict[str, bytes], unpacked: dict[str, bytes], bad_hash: str = "") -> Path:
    """A minimal asar in Electron's layout: pickle(header size), pickle(JSON header), file data."""
    tree: dict = {"files": {}}
    blob, offset = b"", 0

    def put(rel, entry):
        node = tree
        for part in rel.split("/")[:-1]:
            node = node["files"].setdefault(part, {"files": {}})
        node["files"][rel.split("/")[-1]] = entry

    for rel, data in files.items():
        digest = hashlib.sha256(data).hexdigest() if rel != bad_hash else "0" * 64
        put(rel, {"size": len(data), "offset": str(offset), "integrity": {"algorithm": "SHA256", "hash": digest}})
        blob += data
        offset += len(data)
    for rel, data in unpacked.items():
        put(rel, {"size": len(data), "unpacked": True})
        target = folder / "app.asar.unpacked" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    header = json.dumps(tree).encode()
    pad = (4 - len(header) % 4) % 4
    pickle = struct.pack("<II", len(header) + 4 + pad, len(header)) + header + b"\0" * pad
    asar = folder / "app.asar"
    asar.write_bytes(struct.pack("<II", 4, len(pickle)) + pickle + blob)
    return asar


class Asar(unittest.TestCase):
    def test_reads_packed_and_unpacked_files_and_checks_hashes(self):
        with tempfile.TemporaryDirectory() as d:
            asar = make_asar(Path(d), {"package.json": b'{"version": "9.9.9"}', "out/a.txt": b"packed"},
                             {"out/skills/pen-dev/SKILL.md": b"skill"})
            app = pen.PenApp(asar)
            self.assertEqual(app.version(), "9.9.9")
            self.assertEqual(app.read("out/a.txt"), b"packed")
            self.assertEqual(app.read_skill_file("SKILL.md"), "skill")
            self.assertIsNone(app.read("out/missing"))
            (Path(d) / "bad").mkdir()
            bad = make_asar(Path(d) / "bad", {"out/a.txt": b"x"}, {}, bad_hash="out/a.txt")
            with self.assertRaises(pen.PenAppError):
                pen.PenApp(bad).read("out/a.txt")

    def test_skill_paths_stay_in_the_skill_folder(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "out" / "skills" / "pen-dev"
            (root / "guide").mkdir(parents=True)
            (root / "SKILL.md").write_text("s", encoding="utf-8")
            (Path(d) / "package.json").write_text("{}", encoding="utf-8")
            app = pen.PenApp(d)
            self.assertEqual(app.read_skill_file("guide/../SKILL.md"), "s")
            (Path(d) / "out" / "skills" / "pen-dev-x").mkdir()
            (Path(d) / "out" / "skills" / "pen-dev-x" / "a.md").write_text("sibling", encoding="utf-8")
            for bad in ("../../package.json", "/etc/passwd", "C:/x.md", "../pen-dev-x/a.md"):
                with self.assertRaisesRegex(pen.PenAppError, "Invalid skill path"):
                    app.read_skill_file(bad)
            with self.assertRaisesRegex(pen.PenAppError, "EISDIR"):
                app.read_skill_file("")
            with self.assertRaisesRegex(pen.PenAppError, "ENOENT"):
                app.read_skill_file("nope.md")


class Declarations(unittest.TestCase):
    SRC = ('const a=1,data={k:`x${`y${1}`}`,re:/[`"]+/g,s:"},;"},b=2;function f(t){return t.k+g(t)}'
           'function g(t){return /\\//.test(t.re.source)?"r":"n"}let h=class{m(){return 3}};')

    def test_cuts_initialisers_functions_and_classes(self):
        self.assertEqual(next(pen.declarations(self.SRC, "data")),
                         'let data={k:`x${`y${1}`}`,re:/[`"]+/g,s:"},;"};')
        self.assertEqual(next(pen.declarations(self.SRC, "b")), "let b=2;")
        self.assertEqual(next(pen.declarations(self.SRC, "f")), "function f(t){return t.k+g(t)}")
        self.assertEqual(next(pen.declarations(self.SRC, "h")), "let h=class{m(){return 3}};")
        self.assertEqual(pen.enclosing_function(self.SRC, '"r"'), "g")

    def test_module_level_first_and_the_other_declaration_shapes(self):
        src = ('function w(){function yd(t){return 1}return yd}const{randomUUID:R}=new U({n:5});var o={},G,M;'
               'function yd(t){return t.charCodeAt(0)}let Q=new Map;for(const t of P)Q.set(t.name,t);let N=[];'
               'for(const t of P)other(t);')
        depth = pen.DepthIndex(src)
        self.assertEqual(next(pen.declarations(src, "yd", depth)), "function yd(t){return t.charCodeAt(0)}")
        self.assertEqual(next(pen.declarations(src, "yd")), "function yd(t){return 1}")  # without the index
        self.assertEqual(next(pen.declarations(src, "R", depth)), "let{randomUUID:R}=new U({n:5});")
        self.assertEqual(next(pen.declarations(src, "G", depth)), "let G;")
        # a registry filled right after its declaration (svgo's builtin plugins) keeps its loop
        self.assertEqual(next(pen.declarations(src, "Q", depth)), "let Q=new Map;for(const t of P)Q.set(t.name,t);")
        self.assertEqual(next(pen.declarations(src, "N", depth)), "let N=[];")

    @unittest.skipUnless(HAS_PLAYWRIGHT, "needs playwright")
    def test_pen_code_pulls_in_what_evaluation_asks_for(self):
        class Src:
            def bundle(self):
                return Declarations.SRC

        rt = Runtime(timeout=10)
        try:
            code = pen.PenCode(Src(), rt.call_pen)
            self.assertEqual(code.call("f", {"k": "v", "re": {"source": "/"}}), {"ok": True, "value": "vr"})
            self.assertEqual(list(code._decls), ["g", "f"])
        finally:
            rt.close()


class Names(unittest.TestCase):
    def test_document_file_name_follows_pens_slug(self):
        self.assertEqual(document_file_name("Timber Website!"), "timber-website.pen")
        self.assertEqual(document_file_name("--Ünïcode  Café.pen"), "ünïcode-café.pen")
        self.assertEqual(document_file_name("日本語 デザイン"), "日本語-デザイン.pen")
        self.assertIsNone(document_file_name("***"))
        self.assertIsNone(document_file_name(None))
        self.assertEqual(document_file_name("a" * 59 + " b"), "a" * 59 + ".pen")

    def test_new_documents_never_overwrite(self):
        with tempfile.TemporaryDirectory() as d:
            first = create_document_in_folder(Path(d), "x.pen")
            second = create_document_in_folder(Path(d), "x.pen")
            third = create_document_in_folder(Path(d), "x.pen")
            self.assertEqual([p.name for p in (first, second, third)], ["x.pen", "x-2.pen", "x-3.pen"])
            self.assertEqual(first.read_text(encoding="utf-8"), empty_document())
            self.assertEqual(empty_document(), '{\n  "version": "2.26",\n  "children": []\n}')


class Catalog(unittest.TestCase):
    def test_future_document_cannot_be_attached_for_editing(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "future.pen"
            original = b'{"version":"99.0","children":[]}'
            path.write_bytes(original)
            app = App(enable_open_canvas=True)
            reply = app.call("open_canvas", {"type": "existing", "canvasUri": path.as_uri()})
            self.assertTrue(reply.is_error)
            self.assertIsNone(app.session)
            self.assertTrue(app.call("save", {"uri": path.as_uri()}).is_error)
            self.assertEqual(path.read_bytes(), original)

    def test_flags_choose_the_tools_like_pens_mcp_server(self):
        self.assertEqual(App(runtime=Runtime()).tool_names(),
                         ["execute", "get_app_state", "get_style", "read_skill", "save"])
        self.assertEqual(App(runtime=Runtime(), enable_start_task=True, enable_open_canvas=True,
                             disable_save_tool=True).tool_names(),
                         ["execute", "get_app_state", "get_style", "open_canvas", "read_skill", "start_task"])

    def test_no_document_state_is_pens_text(self):
        app = App(runtime=Runtime())
        text = app.app_state()
        self.assertIn("- No document is open. This is a chat without a canvas", text)
        self.assertTrue(text.endswith("- Generate: unavailable until the user signs in to pen.dev. Create images "
                                      "with your own tools instead."))
        for name in ("execute", "save"):  # both need a document
            self.assertTrue(app.call(name, {"uri": "file:///x.pen", "input": "1"}).is_error)
        self.assertEqual(app.call("start_task", {"type": "chat", "skills": []}).text,
                         "Unknown tool 'start_task'")  # not listed without --enable-start-task


@unittest.skipUnless(SNAPSHOT.is_file(), "needs the inspection snapshot (Pen's app files)")
class SkillsFromPen(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.app = App(runtime=Runtime(timeout=30), pen_app=SNAPSHOT, workspace=self.tmp.name,
                       enable_start_task=True, enable_open_canvas=True)

    def tearDown(self):
        self.app.close()
        self.tmp.cleanup()

    def test_read_skill_is_pens_answer(self):
        r = self.app.call("read_skill", {})
        self.assertFalse(r.is_error)
        self.assertEqual(r.text, live_text("integrated-read_skill.json"))
        self.assertTrue(self.app.call("read_skill", {"path": "../../package.json"}).is_error)

    def test_start_task_is_pens_answer(self):
        self.app.session = App(VALID, runtime=self.app.runtime).session  # Pen had a document open
        r = self.app.call("start_task", {"type": "chat", "skills": ["pen-schema.md"]})
        self.assertEqual(r.text, live_text("integrated-start_task.json"))
        r = self.app.call("start_task", {"type": "chat", "skills": ["nope.md", "nope.md"]})
        self.assertEqual(r.text, "<path>nope.md</path>\nNot found. Use a path from the SKILL.md quick reference.")
        self.assertEqual(self.app.call("start_task", {"type": "chat", "skills": []}).text, "Nothing loaded.")

    def test_start_task_and_open_canvas_open_documents(self):
        r = self.app.call("open_canvas", {"type": "chat"})
        self.assertEqual((r.is_error, r.text), (True, 'type must be "new" or "existing".'))
        r = self.app.call("open_canvas", {"type": "existing", "canvasUri": Path(self.tmp.name, "no.pen").as_uri()})
        self.assertTrue(r.is_error)
        self.assertIn("could not be opened, so there is no canvas to work on.", r.text)
        r = self.app.call("start_task", {"type": "new", "canvasName": "Timber Website", "skills": []})
        made = Path(self.tmp.name) / "timber-website.pen"
        self.assertEqual(r.text, f"The canvas is open on `{made.resolve().as_uri()}`.")
        self.assertTrue(made.is_file())
        self.assertIn("- Pages: `", self.app.app_state())
        self.assertEqual(self.app.call("open_canvas", {"type": "new"}).text,
                         "This chat already has a canvas. Read it with `get_app_state`.")

    @unittest.skipUnless(HAS_PLAYWRIGHT, "needs playwright (get_style runs Pen's code in the sandbox)")
    def test_get_style_runs_pens_code(self):
        listing = self.app.call("get_style", {})
        self.assertTrue(listing.text.startswith("# Available Styles\n\nCall get_style again with a style name\n\n"
                                                "## Styles\n\n- \"Aerial Gravitas\": "))
        asked = self.app.call("get_style", {"name": "Aerial Gravitas"})
        self.assertTrue(asked.text.startswith("## Required arguments\n\nCall get_style again and fill in all "
                                              "arguments from the options below:\n\n\"colorPalette\":\n"))
        bad = self.app.call("get_style", {"name": "Nope"})
        self.assertTrue(bad.is_error)
        self.assertTrue(bad.text.startswith('Unknown style: "Nope". Valid names: Aerial Gravitas, '))
        full = self.app.call("get_style", {"name": "Aerial Gravitas", "params": {
            "headings": "Anton", "body": "Inter", "captions": "Inter", "data": "Geist Mono",
            "colorPalette": "Minimal Ink",
            "decorativeImagery": "Aerial Photography"}})
        self.assertFalse(full.is_error, full.text)
        self.assertIn("## Typography\n\nheadings: Anton\nbody: Inter", full.text)
        self.assertIn("## roundness\n\n```yaml\nrounded.none: 0\n", full.text)  # its only option, filled in by Pen
        styled = self.app.call("start_task", {"type": "chat", "skills": [], "style": True})
        self.assertEqual(styled.text, listing.text)


CARD_DOC = {"version": "2.26", "children": [{"type": "page", "id": "pg", "name": "Page 1", "children": [
    {"type": "frame", "id": "card", "name": "Card", "x": 0, "y": 0, "width": 240, "height": 120, "fill": "#FFFFFF",
     "layout": "vertical", "padding": 16, "gap": 8, "children": [
         {"type": "text", "id": "t1", "name": "Title", "content": "A & <b>", "fontFamily": "Inter", "fontSize": 20,
          "fontWeight": "700", "fill": "#111111"}]},
    {"type": "rectangle", "id": "r1", "x": 300, "y": 0, "width": 80, "height": 80, "fill": "#3366FF"}]}]}


class ExportRules(unittest.TestCase):
    def nodes(self, doc=None):
        from penx.export import _scene, find  # noqa: PLC0415

        pages = _scene(doc or CARD_DOC)
        return pages, lambda i: find(pages, i)

    def test_overlapping_siblings_join_a_frame_and_the_body_takes_its_fill(self):
        from penx.export import body_background, with_overlapping  # noqa: PLC0415

        doc = json.loads(json.dumps(CARD_DOC))
        doc["children"][0]["children"][1]["x"] = 200  # now over the card
        _, get = self.nodes(doc)
        self.assertEqual([n.r.id for n in with_overlapping([get("card")])], ["card", "r1"])
        _, get = self.nodes()
        self.assertEqual([n.r.id for n in with_overlapping([get("card")])], ["card"])
        self.assertEqual(body_background([get("card")]), "#FFFFFF")
        self.assertEqual(body_background([get("t1")]), "#FFFFFF")  # the nearest frame above
        self.assertIsNone(body_background([get("card"), get("r1")]))  # their common ancestor is the page

    def test_laid_out_boxes_replace_stored_geometry(self):
        from penx.export import layout_key, position, with_overlapping, world_bounds  # noqa: PLC0415

        _, get = self.nodes()
        self.assertEqual(layout_key(get("card")), "card")
        boxes = {"card": {"x": 0, "y": 0, "local": [0, 0, 380, 120], "world": [0, 0, 380, 120]},
                 "r1": {"x": 100, "y": 10, "local": [100, 10, 150, 60], "world": [100, 10, 150, 60]}}
        self.assertEqual(world_bounds(get("r1"), boxes), (100, 10, 150, 60))
        self.assertEqual(position(get("r1"), boxes), (100.0, 10.0))
        self.assertEqual([n.r.id for n in with_overlapping([get("card")], boxes)], ["card", "r1"])

    def test_font_matching_and_assets(self):
        from penx.export import match_font  # noqa: PLC0415
        from penx.render.html import relative_asset  # noqa: PLC0415

        rec = {"name": "X", "styles": [{"weight": 400}, {"weight": 700}, {"weight": 400, "italic": True}]}
        self.assertEqual(match_font([rec], "x", 600, False)[1], 1)
        self.assertEqual(match_font([rec], "X", 700, True)[1], 2)  # the right slant wins over the weight
        self.assertIsNone(match_font([rec], "Y", 400, False))
        folder = Path(tempfile.gettempdir()) / "doc"
        self.assertEqual(relative_asset((folder / "img" / "a.png").as_uri(), folder), "img/a.png")
        self.assertEqual(relative_asset("img/a.png", folder), "img/a.png")
        self.assertEqual(relative_asset("https://x/y.png", folder), "https://x/y.png")


@unittest.skipUnless(SNAPSHOT.is_file() and HAS_PLAYWRIGHT, "needs the inspection snapshot and playwright")
class CodeExportFromPen(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        path = Path(self.tmp.name) / "doc.pen"
        path.write_text(json.dumps(CARD_DOC), encoding="utf-8")
        self.app = App(path, Runtime(timeout=60), pen_app=SNAPSHOT)

    def tearDown(self):
        self.app.close()
        self.tmp.cleanup()

    def test_html_css_runs_pens_writer_scaffold_and_prettier(self):
        r = self.app.call("execute", {"uri": self.app.session.uri, "input": 'Export(["card"],"html-css","card.html")'})
        self.assertFalse(r.is_error, r.text)
        html = (Path(self.tmp.name) / "card.html").read_text(encoding="utf-8")
        self.assertTrue(html.startswith('<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8">\n'))
        self.assertIn('<link href="https://fonts.googleapis.com/css2?family=Inter%3Awght%40100..900&display=swap" '
                      'rel="stylesheet">', html)
        self.assertIn('<body style="background-color: #FFFFFF">', html)
        self.assertIn('<div data-pencil-name="Title" style="box-sizing: border-box; color: #111111; ', html)
        self.assertIn(">A &amp; &lt;b&gt;</div>", html)
        self.assertNotIn("data-pencil-id", html)  # includeLayerIds defaults to false

    def test_html_tailwind_for_a_page(self):
        r = self.app.call("execute", {"uri": self.app.session.uri, "input":
                                      'Export(["pg"],"html-tailwind","p.html",{includeHtmlScaffold:false,'
                                      'includeLayerIds:true,includeLayerNames:false})'})
        self.assertFalse(r.is_error, r.text)
        html = (Path(self.tmp.name) / "p.html").read_text(encoding="utf-8")
        self.assertTrue(html.startswith('<div class="relative w-[380px] h-[120px]">'), html)
        self.assertIn('<div data-pencil-id="r1" class="box-border w-[80px] h-[80px] absolute left-[300px] top-0 '
                      'bg-[#3366FF]"></div>', html)
        self.assertNotIn("<!doctype", html)


if __name__ == "__main__":
    unittest.main()
