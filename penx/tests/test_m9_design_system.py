"""M9 design system tests: components, variants, slots, tokens/themes, multi-doc library sync & JSON/CSS/docs export."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from penx import check, design_system as ds, editor_ops
from penx.penio import load
from penx.render import render
from penx.session import DocumentSession

from .helpers import run_cli


def _empty_page_doc(page_name: str = "Page 1") -> dict:
    return {
        "version": "2.26",
        "children": [{"type": "page", "id": "pg", "name": page_name, "children": []}],
    }


class ComponentVariantSlotAndTokenOps(unittest.TestCase):
    def test_make_instantiate_push_reset_detach_variants_and_slots(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "sys.pen"
            p.write_text(json.dumps(_empty_page_doc()), encoding="utf-8")
            sess = DocumentSession.open(p, record_recovery=False)

            # Create card with a slot container & promote to reusable component
            card = editor_ops.create_node(sess, "pg", "frame", {
                "id": "card_master", "name": "Card", "width": 240, "height": 120,
                "layout": "vertical", "padding": 16, "gap": 8, "fill": "$surface",
            })
            editor_ops.create_node(sess, card["id"], "text", {
                "id": "card_title", "name": "Title", "content": "Default Title", "fill": "$ink",
            })
            slot_box = editor_ops.create_node(sess, card["id"], "frame", {
                "id": "card_body", "name": "BodySlot", "width": "fill_container", "height": 40,
            })
            ds.define_slot(sess, slot_box["id"], [])
            ds.make_component(sess, card["id"])
            ds.set_theme_axis(sess, "mode", ["light", "dark"])
            ds.set_variable(sess, "surface", "color", [
                {"value": "#FFFFFF", "theme": {"mode": "light"}},
                {"value": "#0F172A", "theme": {"mode": "dark"}},
            ])
            ds.set_variable(sess, "ink", "color", [
                {"value": "#111827", "theme": {"mode": "light"}},
                {"value": "#F8FAFC", "theme": {"mode": "dark"}},
            ])

            # Instantiate with descendant override + filled slot + dark theme
            inst = ds.instantiate_component(
                sess, "pg", "card_master", x=300, y=0,
                descendants={"card_title": {"content": "Custom Card"}},
                theme={"mode": "dark"},
            )
            ds.fill_slot(sess, inst["id"], "card_body", [
                {"type": "text", "id": "slot_txt", "content": "Injected Slot Content", "fill": "$ink"},
            ])
            html = render(sess.doc, base=Path(d), use_layout=True).html
            self.assertIn("Custom Card", html)
            self.assertIn("Injected Slot Content", html)
            self.assertIn("#0F172A", html)

            # Push overrides to master -> master title becomes "Custom Card", instance descendants cleared
            applied = ds.push_overrides_to_master(sess, inst["id"])
            self.assertGreaterEqual(applied, 1)
            master_title = sess.doc["children"][0]["children"][0]["children"][0]
            self.assertEqual(master_title["content"], "Custom Card")

            # Detach instance -> becomes concrete standalone frame with fresh child IDs
            detached = ds.detach_instance(sess, inst["id"])
            self.assertEqual(detached["type"], "frame")
            self.assertNotIn("ref", detached)

            # Create variants set & switch active variant on instance
            vset = ds.create_variants_set(
                sess, "pg", "Badge",
                axes={"tone": ["neutral", "alert"]},
                variants=[
                    ({"tone": "neutral"}, {"id": "b_neu", "name": "Neutral", "width": 80, "height": 28, "fill": "#E2E8F0"}),
                    ({"tone": "alert"}, {"id": "b_alt", "name": "Alert", "width": 80, "height": 28, "fill": "#DC2626"}),
                ],
                x=0, y=200,
            )
            vinst = ds.instantiate_component(sess, "pg", vset["id"], x=300, y=200, variant={"tone": "alert"})
            html_v = render(sess.doc, base=Path(d), use_layout=True).html
            self.assertIn("#DC2626", html_v)
            ds.set_instance_variant(sess, vinst["id"], {"tone": "neutral"})
            self.assertEqual(sess.doc["children"][0]["children"][-1]["variant"]["tone"], "neutral")


class MultiDocumentLibrarySyncAndExport(unittest.TestCase):
    def test_upstream_library_update_syncs_two_consumer_docs_preserving_overrides_and_themes(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            lib_path = root / "ui-kit.pen"
            web_path = root / "web-app.pen"
            mob_path = root / "mobile-app.pen"

            # 1. Create shared UI Kit library with themed tokens & reusable Button component
            lib_path.write_text(json.dumps(_empty_page_doc("Components")), encoding="utf-8")
            lib_sess = DocumentSession.open(lib_path, record_recovery=False)
            ds.set_theme_axis(lib_sess, "mode", ["light", "dark"])
            ds.set_variable(lib_sess, "brand", "color", [
                {"value": "#2563EB", "theme": {"mode": "light"}},
                {"value": "#60A5FA", "theme": {"mode": "dark"}},
            ])
            ds.set_variable(lib_sess, "onBrand", "color", "#FFFFFF")
            ds.set_variable(lib_sess, "radiusMd", "number", 8)
            btn = editor_ops.create_node(lib_sess, "pg", "frame", {
                "id": "btn", "name": "PrimaryButton", "width": 160, "height": 44,
                "fill": "$brand", "cornerRadius": 8, "layout": "horizontal", "padding": [10, 16], "gap": 8,
            })
            editor_ops.create_node(lib_sess, btn["id"], "text", {
                "id": "btn_label", "name": "Label", "content": "Submit", "fontSize": 15, "fill": "$onBrand",
            })
            slot = editor_ops.create_node(lib_sess, btn["id"], "frame", {
                "id": "btn_slot", "name": "TrailingSlot", "width": 16, "height": 16,
            })
            ds.define_slot(lib_sess, slot["id"], [])
            ds.make_component(lib_sess, btn["id"])
            lib_sess.save()

            # 2. Create TWO consumer documents importing ui-kit.pen with distinct overrides & themes!
            # Consumer A (Web App): Light theme, custom CTA label "Launch Workspace"
            web_path.write_text(json.dumps(_empty_page_doc("Web Home")), encoding="utf-8")
            web_sess = DocumentSession.open(web_path, record_recovery=False)
            ds.add_import(web_sess, "ui", "ui-kit.pen")
            ds.set_node_theme(web_sess, "pg", {"mode": "light"})
            web_inst = ds.instantiate_component(
                web_sess, "pg", "ui:btn", x=20, y=20, name="HeroCTA",
                descendants={"btn_label": {"content": "Launch Workspace"}},
            )
            ds.fill_slot(web_sess, web_inst["id"], "btn_slot", [
                {"type": "ellipse", "id": "web_dot", "width": 10, "height": 10, "fill": "#FFFFFF"},
            ])
            ds.sync_imports(web_sess, apply=True)
            web_sess.save()

            # Consumer B (Mobile App): Dark theme, custom CTA label "Continue Mobile"
            mob_path.write_text(json.dumps(_empty_page_doc("Mobile Home")), encoding="utf-8")
            mob_sess = DocumentSession.open(mob_path, record_recovery=False)
            ds.add_import(mob_sess, "ui", "ui-kit.pen")
            ds.set_node_theme(mob_sess, "pg", {"mode": "dark"})
            ds.instantiate_component(
                mob_sess, "pg", "ui:btn", x=16, y=40, name="MobileCTA",
                descendants={"btn_label": {"content": "Continue Mobile"}},
            )
            ds.sync_imports(mob_sess, apply=True)
            mob_sess.save()

            # Verify initial renders differ by theme and instance override
            web_html_v1 = render(load(web_path).doc, base=root, use_layout=True).html
            mob_html_v1 = render(load(mob_path).doc, base=root, use_layout=True).html
            self.assertIn("Launch Workspace", web_html_v1)
            self.assertIn("#2563EB", web_html_v1)
            self.assertIn("Continue Mobile", mob_html_v1)
            self.assertIn("#60A5FA", mob_html_v1)

            # 3. Update the shared master library: new cornerRadius=18, updated dark brand color #38BDF8, new high-contrast theme!
            lib_sess = DocumentSession.open(lib_path, record_recovery=False)
            editor_ops.update_props(lib_sess, ["btn"], {"cornerRadius": 18})
            ds.set_theme_axis(lib_sess, "mode", ["light", "dark", "high-contrast"])
            ds.set_variable(lib_sess, "brand", "color", [
                {"value": "#1D4ED8", "theme": {"mode": "light"}},
                {"value": "#38BDF8", "theme": {"mode": "dark"}},
                {"value": "#000000", "theme": {"mode": "high-contrast"}},
            ])
            lib_sess.save()

            # 4. Run `penx sync` on BOTH consumer documents!
            for consumer in (web_path, mob_path):
                code, out, err = run_cli("sync", consumer, "--json")
                self.assertEqual(code, 0, err)
                res = json.loads(out)
                self.assertTrue(res["saved"])
                self.assertIn("ui:btn", res["updated_components"])
                self.assertIn("ui:brand", res["updated_tokens"])
                self.assertIn("mode", res["synced_theme_axes"])
                self.assertGreaterEqual(res["preserved_overrides"], 1)

            # 5. Re-open & render BOTH docs: upstream master updates propagated AND overrides + themes preserved!
            web_loaded = load(web_path)
            mob_loaded = load(mob_path)
            web_doc2 = web_loaded.doc
            mob_doc2 = mob_loaded.doc
            self.assertNotIn("_penxSync", web_doc2)
            self.assertNotIn("_penxSync", mob_doc2)
            self.assertEqual(check.summarize(check.run(web_loaded)[0])["counts"]["error"], 0)
            self.assertEqual(web_doc2["children"][0]["theme"], {"mode": "light"})
            self.assertEqual(mob_doc2["children"][0]["theme"], {"mode": "dark"})
            self.assertIn("high-contrast", web_doc2["themes"]["mode"])
            self.assertIn("high-contrast", mob_doc2["themes"]["mode"])

            web_html_v2 = render(web_doc2, base=root, use_layout=True).html
            mob_html_v2 = render(mob_doc2, base=root, use_layout=True).html
            # Updated master radius (18px) & updated themed brand colors (#1D4ED8 light vs #38BDF8 dark)
            self.assertIn("border-radius: 18px", web_html_v2)
            self.assertIn("border-radius: 18px", mob_html_v2)
            self.assertIn("#1D4ED8", web_html_v2)
            self.assertIn("#38BDF8", mob_html_v2)
            # Instance overrides & slot contents preserved in BOTH documents!
            self.assertIn("Launch Workspace", web_html_v2)
            self.assertIn("web_dot", web_html_v2)
            self.assertIn("Continue Mobile", mob_html_v2)

            # Both consumer docs still pass strict schema validation with 0 errors!
            for consumer in (web_path, mob_path):
                issues, _ = check.run(load(consumer))
                errs = [i for i in issues if i.severity == "error"]
                self.assertEqual(errs, [], [i.as_dict() for i in errs])

            # 6. Export W3C JSON tokens, CSS custom properties, Markdown & HTML docs via `penx tokens`!
            ds_out = root / "ds-export"
            code, out, err = run_cli("tokens", lib_path, "-o", ds_out, "--title", "UI Kit 1.0", "--json")
            self.assertEqual(code, 0, err)
            tok_json = json.loads((ds_out / "tokens.json").read_text(encoding="utf-8"))
            self.assertEqual(tok_json["brand"]["$type"], "color")
            self.assertEqual(tok_json["brand"]["$value"], "#1D4ED8")
            self.assertEqual(tok_json["radiusMd"]["$value"], 8)

            tok_css = (ds_out / "tokens.css").read_text(encoding="utf-8")
            self.assertIn(":root {", tok_css)
            self.assertIn("--brand: #1D4ED8;", tok_css)
            self.assertIn('[data-theme-mode="dark"]', tok_css)
            self.assertIn("--brand: #38BDF8;", tok_css)

            ds_md = (ds_out / "design-system.md").read_text(encoding="utf-8")
            self.assertIn("# UI Kit 1.0", ds_md)
            self.assertIn("PrimaryButton", ds_md)
            self.assertIn("TrailingSlot", ds_md)

            ds_html = (ds_out / "design-system.html").read_text(encoding="utf-8")
            self.assertIn("<title>UI Kit 1.0</title>", ds_html)
            self.assertIn("PrimaryButton", ds_html)

    def test_unc_network_import_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.pen"
            p.write_text(json.dumps(_empty_page_doc()), encoding="utf-8")
            sess = DocumentSession.open(p, record_recovery=False)
            with self.assertRaises(editor_ops.EditorError):
                ds.add_import(sess, "remote", r"\\server\share\lib.pen")


if __name__ == "__main__":
    unittest.main()
