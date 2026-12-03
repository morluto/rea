"""penx against Pen's own validator, migrations and serializer (cut from the snapshot bundle, run in Node).

Skips when `node` or the snapshot ZIP is missing. A snapshot whose hash is not the analysed build fails
instead of skipping. Counts can be raised with PENX_CONFORMANCE_CASES.
"""
from __future__ import annotations

import collections
import json
import os
import random
import unittest

from penx import check, patch, schema
from penx.jsval import stringify, to_plain
from penx.migrate import STEPS, MigrationError, migrate
from penx.penio import parse_bytes

from . import corpus
from .oracle import SNAPSHOT_SHA256, Oracle, available, snapshot_digest

SKIP = available()
CASES = int(os.environ.get("PENX_CONFORMANCE_CASES", "2000"))


def _copy(d):
    return json.loads(json.dumps(d))


def _errors(errs) -> collections.Counter:
    return collections.Counter((e["path"], e["message"], bool(e.get("unexpectedProperty"))) for e in errs)


@unittest.skipIf(SKIP, SKIP or "")
class Conformance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        digest = snapshot_digest()
        if digest != SNAPSHOT_SHA256:  # a failure, not a skip: the oracle would compare against another build
            raise AssertionError(f"snapshot sha256 {digest} is not the analysed build {SNAPSHOT_SHA256}")
        cls.oracle = Oracle()
        cls.raw = corpus.bundled()
        cls.migrated = cls.oracle.migrate([_copy(d) for d in cls.raw.values()])
        cls.units = [u for d in cls.migrated for u in corpus.units(d)]
        cls.raw_units = [u for d in cls.raw.values() for u in corpus.units(d)]

    @classmethod
    def tearDownClass(cls):
        cls.oracle.close()

    def assert_migration_parity(self, docs):
        expected = self.oracle.batch([{"op": "migrate", "doc": d} for d in docs])
        for i, (doc, js) in enumerate(zip(docs, expected)):
            try:
                py = to_plain(migrate(_copy(doc))[0])
            except MigrationError:
                py = None
            with self.subTest(case=i):
                if "error" in js:
                    self.assertIsNone(py, js["error"])
                else:
                    self.assertIsNotNone(py)
                    self.assertEqual(json.dumps(py), json.dumps(js["ok"]))

    def assert_validator_parity(self, docs):
        expected = self.oracle.validate(docs)
        bad = [i for i, (d, js) in enumerate(zip(docs, expected))
               if _errors(schema.validate(_copy(d)).errors) != _errors(js)]
        if bad:
            i = bad[0]
            got, want = _errors(schema.validate(_copy(docs[i])).errors), _errors(expected[i])
            self.fail(f"{len(bad)}/{len(docs)} differ; case {i}: penx only {list(got - want)[:3]}, "
                      f"Pen only {list(want - got)[:3]}")

    def test_bundled_documents_migrate_identically(self):
        self.assertEqual(len(self.raw), 11)
        self.assert_migration_parity(list(self.raw.values()))

    def test_migration_of_mutated_documents(self):
        self.assert_migration_parity(corpus.mutations(self.raw_units, CASES, seed=11))

    def test_migration_from_every_source_version(self):
        docs = corpus.mutations(self.raw_units, CASES, seed=12)
        rng = random.Random(12)
        # oracle.mjs extracts Pen's 2.0..2.26 migration chain (Fit); 1.0->2.0 legacy conversion is tested in test_m1_document_model.py
        v2_steps = sorted(v for v in STEPS if v != "1.0")
        for d in docs:
            d["version"] = rng.choice(v2_steps)
        self.assert_migration_parity(docs)

    def test_bundled_documents_validate_identically(self):
        self.assert_validator_parity(self.migrated)
        self.assertTrue(all(not e for e in self.oracle.validate(self.migrated)))

    def test_validator_on_single_mutations(self):
        self.assert_validator_parity(corpus.mutations(self.units, CASES, seed=1))

    def test_validator_on_double_mutations(self):
        rng = random.Random(3)
        docs = [corpus.mutate(d, rng) for d in corpus.mutations(self.units, CASES, seed=3)]
        self.assert_validator_parity(docs)

    def test_serialization_matches_json_stringify(self):
        docs = list(self.raw.values()) + self.migrated + corpus.mutations(self.units, CASES // 4, seed=21)
        expected = [x["ok"] for x in self.oracle.batch([{"op": "stringify", "doc": d} for d in docs])]
        bad = [i for i, (d, js) in enumerate(zip(docs, expected)) if stringify(d, "  ") != js]
        self.assertEqual(bad, [])

    def test_diff_then_apply_reproduces_the_target(self):
        rng = random.Random(5)
        olds = corpus.mutations(self.units, CASES // 4, seed=5)
        for i, old in enumerate(olds):
            new = corpus.mutate(corpus.mutate(old, rng), rng)
            ops = patch.diff(old, new)
            with self.subTest(case=i):
                self.assertTrue(patch.same(patch.apply(old, ops), new))
                self.assertEqual(patch.diff(new, new), [])

    def test_penx_adds_nothing_to_bundled_documents(self):
        """Pen ships these files, so penx's reference, binding, identity and range rules must accept them."""
        for name, d in self.raw.items():
            with self.subTest(name):
                issues, _ = check.run(parse_bytes(json.dumps(d).encode()))
                self.assertEqual([i.as_dict() for i in issues if i.code != "version.migrated"], [])


if __name__ == "__main__":
    unittest.main()
