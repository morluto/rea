"""Check prepared website metadata ignores inert document content."""

import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PREPARE = load_script("prepare-website")


class PrepareWebsiteChecks(unittest.TestCase):
    def test_breadcrumb_metadata_ignores_inert_template_content(self):
        url = "https://rea.tools/guides/example/"
        source = ('<p class="breadcrumb"><a href="../../">Home</a> / '
                  '<a href="../">Guides</a> / <template>Ghost guide</template>Example</p>')
        data = PREPARE.breadcrumb_list(source, url)
        self.assertEqual(data["itemListElement"], [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": "https://rea.tools/"},
            {"@type": "ListItem", "position": 2, "name": "Guides", "item": "https://rea.tools/guides/"},
            {"@type": "ListItem", "position": 3, "name": "Example"},
        ])


if __name__ == "__main__":
    unittest.main()
