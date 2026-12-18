"""Exercise HTML self-closing syntax in translation parsing and rendering."""

import unittest

from website_i18n import Document, prose_units, render_prose


class WebsiteTranslationSelfClosingChecks(unittest.TestCase):
    def test_html_self_closing_start_tags_keep_their_following_content(self):
        for tag, text in (("p", "Hello"), ("section", "Guide")):
            source = f"<main><{tag}/>{text}</{tag}></main>"
            messages = {("page:guide", text): "Bonjour"}
            with self.subTest(tag=tag):
                Document(source)
                self.assertEqual(
                    [(context, value) for context, value, *_ in prose_units(source, "guide")],
                    [("page:guide", text)],
                )
                self.assertEqual(
                    render_prose(source, "guide", messages),
                    f"<main><{tag}/>Bonjour</{tag}></main>",
                )

    def test_foreign_self_closing_tags_keep_their_own_scope(self):
        source = "<main><p>Hello</p><svg><path/><title/></svg></main>"
        self.assertEqual(
            [value for _, value, *_ in prose_units(source, "guide")],
            ["Hello"],
        )
        self.assertEqual(
            render_prose(source, "guide", {("page:guide", "Hello"): "Bonjour"}),
            "<main><p>Bonjour</p><svg><path/><title/></svg></main>",
        )


if __name__ == "__main__":
    unittest.main()
