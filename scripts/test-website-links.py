"""Exercise how external website links are prepared for transport."""

import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


AUDIT = load_script("audit-website-links")


class WebsiteLinkTransportChecks(unittest.TestCase):
    def test_international_hosts_are_idna_encoded_only_for_transport(self):
        for value, transport in (
            ("https://例え.テスト/guide?q=café#part", "https://xn--r8jz45g.xn--zckzah/guide?q=caf%C3%A9"),
            ("https://例え.テスト:8443/guide", "https://xn--r8jz45g.xn--zckzah:8443/guide"),
        ):
            with self.subTest(value=value), patch.object(AUDIT, "urlopen") as probe:
                reply = probe.return_value.__enter__.return_value
                reply.status = 200
                reply.url = transport
                reports = AUDIT.audit_links({value: {AUDIT.AuthoredReference("guide.md", value)}})
                self.assertEqual(probe.call_args.args[0].full_url, transport)
                self.assertEqual(reports[0]["url"], value)
                self.assertEqual(reports[0]["status"], "ok")


if __name__ == "__main__":
    unittest.main()
