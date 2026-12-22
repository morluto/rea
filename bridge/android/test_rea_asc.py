"""Wrapper-boundary tests only; doubles do not establish ASC correctness."""
from contextlib import contextmanager, redirect_stdout
import copy
import hashlib
import importlib.util
import os
import json
import io
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
import warnings
import zipfile
import zlib

spec = importlib.util.spec_from_file_location('rea_asc', Path(__file__).with_name('rea_asc.py'))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


def wrapper_dex(marker=b''):
    data = bytearray(140) + marker
    data[:8] = b'dex\n035\0'
    struct.pack_into('<III', data, 32, len(data), 112, 0x12345678)
    struct.pack_into('<I', data, 52, 112)
    struct.pack_into('<II', data, 104, len(data) - 112, 112)
    struct.pack_into('<IHHIIHHII', data, 112, 2, 0, 0, 1, 0, 0x1000, 0, 1, 112)
    return bytes(data)


def fake_backend():
    def classes(data):
        if data.endswith(b'broken'):
            raise ValueError('malformed DEX')
        return ['Lx/Alpha;', 'Lx/Beta;']

    methods = [NS(cls=NS(fullname='Lx/Alpha;'), name='run',
                  prototype=NS(parameters_type=[], return_type_idx=0)),
               NS(cls=NS(fullname='Lx/Alpha;'), name='run',
                  prototype=NS(parameters_type=[NS(descriptor='I')], return_type_idx=0))]
    dex = NS(methods=methods, strings=['token|\nΩ'],
             get_type=lambda _: NS(descriptor='V'))

    class References:
        def __init__(self, _dex):
            pass

        def find_ref(self, query, mark):
            if query['string'] != 'token' or not mark:
                raise ValueError('incorrect upstream query')
            query['string'] = [0, [1, 0], None]
            return [0, 0, 0]

    return NS(classes=classes, parse=lambda data, name: dex, references=References,
              provenance={'name': 'test-double', 'version': None})


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.apk = Path(self.tmp.name) / 'sample.apk'
        self.archive([('classes.dex', b'first'), ('classes2.dex', b'second'),
                      ('assets/hidden.dex', b'not-covered')])
        self.backend = fake_backend()
        self.patch = patch.object(probe, 'load_backend', return_value=self.backend)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def archive(self, entries):
        with warnings.catch_warnings(), zipfile.ZipFile(self.apk, 'w') as archive:
            warnings.simplefilter('ignore', UserWarning)
            for name, data in entries:
                if data in (b'first', b'second', b'broken', b'a', b'b', b'target'):
                    data = wrapper_dex(data)
                archive.writestr(name, data)

    def run_probe(self, operation='classes', query='Alpha', **changes):
        options = dict(expected_sha256=hashlib.sha256(self.apk.read_bytes()).hexdigest(),
                       max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        options.update(changes)
        return probe.run(self.apk, operation, query, **options)

    def test_inventory_preserves_root_dex_identity_and_substring(self):
        result = self.run_probe()
        self.assertTrue(result['complete'], result)
        self.assertEqual([d['entry'] for d in result['dexes']], ['classes.dex', 'classes2.dex'])
        self.assertEqual([c['descriptor'] for c in result['classes']], ['Lx/Alpha;'] * 2)
        self.assertEqual([c['dex'] for c in result['classes']], [0, 1])
        self.assertEqual(result.get('total_classes'), 4)
        self.assertEqual(result['dexes'][0]['sha256'], hashlib.sha256(wrapper_dex(b'first')).hexdigest())

    def test_inventory_matches_canonical_dotted_names_without_aliasing(self):
        self.backend.classes = lambda _: ['Lfoo/bar$Inner;']
        result = self.run_probe(query='foo.bar$')
        self.assertEqual([c['name'] for c in result['classes']], ['foo.bar$Inner'] * 2)
        self.assertEqual(result['total_classes'], 2)
        self.assertEqual(self.run_probe(query='Lfoo/')['classes'], [])

    def test_availability_needs_no_apk_and_preserves_module_provenance(self):
        self.assertTrue(hasattr(probe, 'availability'), 'availability operation missing')
        result = probe.availability()
        self.assertTrue(result['complete'])
        self.assertEqual(result['provider'], self.backend.provenance)
        self.patch.stop()
        with patch.object(probe, 'load_backend', side_effect=ImportError('missing')):
            result = probe.availability()
            self.assertFalse(result['complete'])
            self.assertEqual(result['error']['kind'], 'provider_unavailable')

    def test_occurrences_preserve_overloads_shared_owners_and_raw_string(self):
        result = self.run_probe('string-refs', 'token')
        self.assertTrue(result['complete'], result)
        rows = result['occurrences'][:3]
        self.assertEqual([r['method_descriptor'] for r in rows], ['()V', '(I)V', '()V'])
        self.assertEqual([r['query_occurrence'] for r in rows], [0, 0, 1])
        self.assertEqual([r['method_index'] for r in rows], [0, 1, 0])
        self.assertTrue(all(r['string'] == 'token|\nΩ' and r['string_index'] == 0
                            and r['offset'] is None for r in rows))
        self.assertEqual(json.loads(json.dumps(result)), result)

    def test_digest_mismatch_fails_before_provider_use(self):
        self.backend.classes = lambda _: self.fail('provider called before hash verification')
        self.assertEqual(self.run_probe(expected_sha256='0' * 64)['error']['kind'], 'identity')

    def test_duplicate_or_nonregular_or_ambiguous_entry_is_rejected(self):
        link = zipfile.ZipInfo('classes.dex')
        link.create_system = 3
        link.external_attr = 0o120777 << 16
        for entries in [[('classes.dex', b'a'), ('classes.dex', b'b')],
                        [('../classes.dex', b'a')], [(link, b'target')]]:
            with self.subTest(entries=entries):
                self.archive(entries)
                result = self.run_probe()
                self.assertFalse(result['complete'])
                self.assertEqual(result['error']['kind'], 'input')

    def test_budgets_reject_before_dex_decode_and_do_not_truncate_success(self):
        self.backend.classes = lambda _: self.fail('DEX decoded over budget')
        for limits in [dict(max_apk_bytes=1), dict(max_dex_bytes=10), dict(max_output_bytes=1)]:
            result = self.run_probe(**limits)
            self.assertFalse(result['complete'])
            self.assertEqual(result['error']['kind'], 'capacity')

    def test_lossy_entry_name_is_rejected_before_provider_use(self):
        self.backend.classes = lambda _: self.fail('provider called for a lossy entry name')
        original = zipfile.ZipFile.infolist

        def lossy(archive):
            entries = original(archive)
            entries[0].orig_filename += '\x00ignored'
            return entries

        original_open = zipfile.ZipFile.open

        def consistent_open(archive, member, *args, **kwargs):
            entry = member if isinstance(member, zipfile.ZipInfo) else archive.getinfo(member)
            saved = entry.orig_filename
            entry.orig_filename = entry.filename
            try:
                return original_open(archive, entry, *args, **kwargs)
            finally:
                entry.orig_filename = saved

        with patch.object(zipfile.ZipFile, 'infolist', lossy), \
                patch.object(zipfile.ZipFile, 'open', consistent_open):
            result = self.run_probe()
        self.assertFalse(result['complete'])
        self.assertEqual(result['error']['kind'], 'input')
        self.assertEqual(result['dexes'], [])

    def unicode_path_archive(self, legacy, unicode):
        utf8 = unicode.encode('utf-8')
        extra = struct.pack('<HH', 0x7075, 5 + len(utf8)) + b'\x01' + struct.pack(
            '<I', zlib.crc32(legacy) & 0xFFFFFFFF) + utf8
        dex = wrapper_dex(b'first')

        def record(name_bytes, extra_bytes, payload, offset):
            crc = zlib.crc32(payload) & 0xFFFFFFFF
            local = struct.pack('<IHHHHHIIIHH', 0x04034B50, 20, 0, 0, 0, 0, crc, len(payload),
                                len(payload), len(name_bytes), 0) + name_bytes + payload
            central = struct.pack('<IHHHHHHIIIHHHHHII', 0x02014B50, 20, 20, 0, 0, 0, 0, crc,
                                  len(payload), len(payload), len(name_bytes), len(extra_bytes), 0, 0,
                                  0, 0, offset) + name_bytes + extra_bytes
            return local, central

        first_local, first_central = record(b'classes.dex', b'', dex, 0)
        second_local, second_central = record(legacy, extra, b'text', len(first_local))
        central = first_central + second_central
        end = struct.pack('<IHHHHIIH', 0x06054B50, 0, 0, 2, 2, len(central),
                          len(first_local) + len(second_local), 0)
        return first_local + second_local + central + end

    def test_unicode_path_extra_name_is_accepted_for_non_root_entries(self):
        data = self.unicode_path_archive('資産.txt'.encode('shift_jis'), '資産.txt')
        self.apk.write_bytes(data)
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self.assertEqual(archive.testzip(), None)
        result = self.run_probe()
        self.assertTrue(result['complete'], result)
        self.assertEqual([d['entry'] for d in result['dexes']], ['classes.dex'])

    def test_unicode_path_extra_name_cannot_rename_a_root_dex(self):
        for legacy, unicode in [(b'assets/hidden.dex', 'classes.dex'), (b'classes.dex', 'assets/other.dex')]:
            with self.subTest(legacy=legacy, unicode=unicode):
                self.backend.classes = lambda _: self.fail('provider called for a renamed root DEX')
                data = self.unicode_path_archive(legacy, unicode)
                self.apk.write_bytes(data)
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    info = archive.infolist()[1]
                    self.assertEqual(archive.testzip(), None)
                    renamed = info.orig_filename != info.filename
                if not renamed:
                    self.assertEqual(info.filename, info.orig_filename)
                    continue
                result = self.run_probe()
                self.assertFalse(result['complete'])
                self.assertEqual(result['error']['kind'], 'input')
                self.assertEqual(result['dexes'], [])

    def test_interrupted_report_keeps_only_finished_dex_progress(self):
        state = {'calls': 0, 'cancel': False}

        def classes(data):
            state['calls'] += 1
            if state['calls'] == 1:
                return ['Lx/Alpha;', 'Lx/Beta;', 'Lx/Gamma;']

            def partial():
                yield 'Lx/Delta;'
                yield 'Lx/Epsilon;'
                state['cancel'] = True
                yield 'Lx/Zeta;'
            return partial()

        self.backend.classes = classes
        for query, names in [('', ['x.Alpha', 'x.Beta', 'x.Gamma']), ('A', ['x.Alpha'])]:
            with self.subTest(query=query):
                state.update(calls=0, cancel=False)
                result = self.run_probe(query=query, cancelled=lambda: state['cancel'])
                self.assertFalse(result['complete'])
                self.assertEqual(result['error']['kind'], 'cancelled')
                self.assertEqual([d['entry'] for d in result['dexes']], ['classes.dex'])
                self.assertEqual(result['coverage']['examined_entries'], ['classes.dex'])
                self.assertEqual([c['name'] for c in result['classes']], names)
                self.assertEqual(result['total_classes'], 3)

    def test_interruption_after_coverage_append_keeps_finished_dex_progress(self):
        state = {'calls': 0, 'hit': False}

        def classes(data):
            state['calls'] += 1
            if state['calls'] == 1:
                return ['Lx/Alpha;', 'Lx/Beta;', 'Lx/Gamma;']
            return ['Lx/Delta;', 'Lx/Epsilon;']

        self.backend.classes = classes
        for query, names in [('', ['x.Alpha', 'x.Beta', 'x.Gamma']), ('A', ['x.Alpha'])]:
            with self.subTest(query=query):
                state.update(calls=0, hit=False)

                def trace(frame, event, arg):
                    if event == 'line' and frame.f_code is probe.run.__code__:
                        result = frame.f_locals.get('result')
                        finished = frame.f_locals.get('finished')
                        if (not state['hit'] and result is not None and finished is not None
                                and len(result['coverage']['examined_entries']) == 2
                                and len(result['coverage']['examined_entries']) > finished['dexes']):
                            state['hit'] = True
                            raise KeyboardInterrupt
                    return trace

                previous = sys.gettrace()
                sys.settrace(trace)
                try:
                    result = self.run_probe(query=query)
                finally:
                    sys.settrace(previous)
                self.assertTrue(state['hit'])
                self.assertFalse(result['complete'])
                self.assertEqual(result['error']['kind'], 'cancelled')
                self.assertEqual([d['entry'] for d in result['dexes']], ['classes.dex'])
                self.assertEqual(result['coverage']['examined_entries'], ['classes.dex'])
                self.assertEqual([c['name'] for c in result['classes']], names)
                self.assertEqual([c['dex'] for c in result['classes']], [0] * len(names))
                self.assertEqual(result['total_classes'], 3)

    def test_total_budget_equal_to_the_expanded_total_is_accepted(self):
        total = sum(len(wrapper_dex(marker)) for marker in (b'first', b'second'))
        self.assertTrue(self.run_probe(max_dex_bytes=total)['complete'])
        result = self.run_probe(max_dex_bytes=total - 1)
        self.assertFalse(result['complete'])
        self.assertEqual(result['error']['kind'], 'capacity')

    def test_crc_failure_and_malformed_dex_are_incomplete(self):
        data = bytearray(self.apk.read_bytes())
        name_size, extra_size = struct.unpack_from('<HH', data, 26)
        data[30 + name_size + extra_size] ^= 1
        self.apk.write_bytes(data)
        result = self.run_probe()
        self.assertEqual(result['error']['kind'], 'input')
        self.archive([('classes.dex', b'first'), ('classes2.dex', b'broken')])
        result = self.run_probe()
        self.assertFalse(result['complete'])
        self.assertEqual(len(result['classes']), 1)
        self.assertEqual(result['error']['kind'], 'analysis')

    def test_cancellation_during_final_cleanup_never_returns_complete(self):
        original = os.fdopen

        @contextmanager
        def interrupted_cleanup(fd, mode):
            with original(fd, mode) as stream:
                yield stream
            raise KeyboardInterrupt

        with patch.object(probe.os, 'fdopen', interrupted_cleanup):
            result = self.run_probe()
        self.assertFalse(result['complete'])
        self.assertEqual(result['error']['kind'], 'cancelled')
        self.assertEqual(len(result['classes']), 2)

    def test_same_bytes_rewrite_and_restored_mtime_invalidates_target_observation(self):
        original = self.apk.read_bytes()
        before = self.apk.stat()
        classes = self.backend.classes

        def rewrite(data):
            time.sleep(0.002)
            self.apk.write_bytes(original)
            os.utime(self.apk, ns=(before.st_atime_ns, before.st_mtime_ns))
            return classes(data)

        self.backend.classes = rewrite
        result = self.run_probe()
        self.assertEqual(self.apk.read_bytes(), original)
        self.assertFalse(result['complete'])
        self.assertEqual(result['error']['kind'], 'identity')

    def test_rejects_malformed_empty_class_headers_and_unverified_041(self):
        original = wrapper_dex()
        wrong_size = bytearray(original)
        struct.pack_into('<I', wrong_size, 32, len(original) + 1)
        bad_range = bytearray(original)
        struct.pack_into('<II', bad_range, 56, 1, len(original))
        for data, kind in [(b'dex' + bytes(109), 'input'), (original[:-1], 'input'),
                           (wrong_size, 'input'), (bad_range, 'input'),
                           (b'dex\n041\0' + original[8:], 'unsupported')]:
            with self.subTest(kind=kind, data=bytes(data)[:8]):
                self.archive([('classes.dex', data)])
                result = self.run_probe()
                self.assertFalse(result['complete'])
                self.assertEqual(result['error']['kind'], kind)

    def test_cancelled_and_empty_scope_never_claim_complete(self):
        result = self.run_probe(cancelled=lambda: True)
        self.assertEqual(result['error']['kind'], 'cancelled')
        self.archive([('assets/only.dex', b'a')])
        self.assertEqual(self.run_probe()['error']['kind'], 'input')

    def test_provider_missing_and_malformed_parameters_are_diagnostic(self):
        self.patch.stop()
        with patch.object(probe, 'load_backend', side_effect=ImportError('droidasc missing')):
            self.assertEqual(self.run_probe()['error']['kind'], 'provider_unavailable')
        for options in [dict(max_dex_bytes=0), dict(expected_sha256='invalid')]:
            self.assertEqual(self.run_probe(**options)['error']['kind'], 'input')

    def test_help_needs_no_provider_or_target(self):
        command = [sys.executable, '-B', str(Path(__file__).with_name('rea_asc.py')), '--help']
        result = subprocess.run(command, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('--max-dex-bytes', result.stdout)

    def test_cli_json_query_preserves_option_like_empty_and_utf16_values(self):
        for query in ['--help', '-foo', '', 'a\x00b', '\ud800', '雨😀']:
            with self.subTest(query=repr(query)):
                result = {'complete': True, 'query': query, 'error': None}
                output = io.StringIO()
                with patch.object(sys, 'argv', ['rea_asc', '--operation', 'classes',
                                              '--query-json=' + json.dumps(query)]), \
                     patch.object(probe, 'run', return_value=result) as run, \
                     patch.object(probe.signal, 'signal'), redirect_stdout(output):
                    self.assertEqual(probe.main(), 0)
                    self.assertEqual(run.call_args.kwargs['query'], query)
                self.assertEqual(json.loads(output.getvalue())['query'], query)

    def test_cli_emits_exactly_the_budgeted_json_without_a_trailing_newline(self):
        result = {'complete': True, 'query': 'x', 'error': None}
        output = io.StringIO()
        with patch.object(sys, 'argv', ['rea_asc', '--operation', 'classes', '--query-json=' + json.dumps('x')]), \
             patch.object(probe, 'run', return_value=result) as run, \
             patch.object(probe.signal, 'signal'), redirect_stdout(output):
            self.assertEqual(probe.main(), 0)
        self.assertEqual(output.getvalue().encode('utf-8'), probe.encoded(result))
        self.assertEqual(run.call_args.kwargs['query'], 'x')

    def test_cli_malformed_query_json_is_typed_input_not_a_traceback(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['rea_asc', '--operation', 'classes', '--query-json=broken']), \
             patch.object(probe, 'run') as run, patch.object(probe.signal, 'signal'), redirect_stdout(output):
            self.assertEqual(probe.main(), 1)
            run.assert_not_called()
        self.assertEqual(json.loads(output.getvalue())['error']['kind'], 'input')


class DirectoryBudgetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.apk = Path(self.tmp.name) / 'sample.apk'
        payload = wrapper_dex(b'first')
        with zipfile.ZipFile(self.apk, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.comment = b'ordinary archive comment'
            archive.writestr('classes.dex', payload)
            archive.writestr('res/drawable-v21/some_reasonably_long_resource_name.xml', b'text')
            info = zipfile.ZipInfo('assets/keep.txt')
            info.comment = b'x' * 1500
            archive.writestr(info, b'text')
        self.data = self.apk.read_bytes()
        self.backend = fake_backend()
        patcher = patch.object(probe, 'load_backend', return_value=self.backend)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_probe(self, **changes):
        options = dict(expected_sha256=hashlib.sha256(self.data).hexdigest(),
                       max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        options.update(changes)
        return probe.run(self.apk, 'classes', 'Alpha', **options)

    def test_normal_archive_with_comment_is_admitted_and_counts_real_entries(self):
        with self.apk.open('rb') as source:
            self.assertEqual(probe.admit_directory(source, len(self.data), 0), 3)

    def test_directory_bytes_are_not_equated_with_the_dex_budget(self):
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        self.assertGreater(size, 1000)
        self.assertTrue(self.run_probe()['complete'])

    def test_metadata_cost_is_bounded_before_entry_objects_exist(self):
        with zipfile.ZipFile(self.apk) as archive:
            cost = sum(probe.ENTRY_OVERHEAD + 4 * len(info.filename.encode('ascii')) + len(info.extra) + len(info.comment)
                       for info in archive.infolist())
        self.assertGreater(cost, 3 * probe.ENTRY_OVERHEAD)
        with patch.object(probe, 'MIN_METADATA_BUDGET', 0):
            with self.apk.open('rb') as source:
                self.assertEqual(probe.admit_directory(source, len(self.data), cost), 3)
            with self.apk.open('rb') as source:
                with self.assertRaises(probe.ProbeError) as rejected:
                    probe.admit_directory(source, len(self.data), cost - 1)
        self.assertEqual(rejected.exception.kind, 'capacity')
        with patch.object(probe, 'MIN_METADATA_BUDGET', cost - 1):
            with patch.object(zipfile.ZipFile, '__init__', lambda archive, *a, **k: self.fail('entry objects constructed')):
                result = self.run_probe(max_dex_bytes=10)
        self.assertEqual(result['error']['kind'], 'capacity')
        self.assertEqual(result['error']['budget'],
                         {'name': 'REA_ASC_MAX_DEX_BYTES', 'effective_bytes': max(10, cost - 1),
                          'floor_bytes': cost - 1})
        self.assertEqual(result['dexes'], [])
        self.assertEqual(probe.admit_directory(io.BytesIO(self.data), len(self.data), 0), 3)

    def test_other_capacity_errors_carry_no_directory_budget(self):
        for changes in [dict(max_apk_bytes=1), dict(max_dex_bytes=10), dict(max_output_bytes=1)]:
            with self.subTest(changes=changes):
                self.assertNotIn('budget', self.run_probe(**changes)['error'])

    def test_small_zip64_directory_is_read_like_the_standard_library(self):
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        end_at = self.data.rfind(b'PK\x05\x06')
        body = self.data[:end_at]
        record = b'PK\x06\x06' + struct.pack('<QHHIIQQQQ', 44, 45, 45, 0, 0, entries, entries, size, offset)
        locator = b'PK\x06\x07' + struct.pack('<IQI', 0, len(body), 1)
        end = bytearray(self.data[end_at:end_at + 22])
        struct.pack_into('<HHII', end, 8, 0xffff, 0xffff, 0xffffffff, 0xffffffff)
        zip64 = body + record + locator + bytes(end) + self.data[end_at + 22:]
        self.assertEqual(probe.admit_directory(io.BytesIO(zip64), len(zip64), 0), 3)
        with zipfile.ZipFile(io.BytesIO(zip64)) as archive:
            self.assertEqual(len(archive.infolist()), 3)

    def test_zip64_record_is_used_whenever_a_locator_precedes_the_end_record(self):
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        end_at = self.data.rfind(b'PK\x05\x06')
        body = self.data[:end_at]
        record = b'PK\x06\x06' + struct.pack('<QHHIIQQQQ', 44, 45, 45, 0, 0, entries, entries, size, offset)
        for marked in (False, True):
            with self.subTest(marked=marked):
                end = bytearray(self.data[end_at:end_at + 22])
                if marked:
                    struct.pack_into('<HHII', end, 8, 0xffff, 0xffff, 0xffffffff, 0xffffffff)
                else:
                    struct.pack_into('<HHII', end, 8, 1, 1, 46, 0)
                locator = b'PK\x06\x07' + struct.pack('<IQI', 0, len(body), 1)
                zip64 = body + record + locator + bytes(end) + self.data[end_at + 22:]
                self.assertEqual(probe.admit_directory(io.BytesIO(zip64), len(zip64), 0), 3)
                with zipfile.ZipFile(io.BytesIO(zip64)) as archive:
                    self.assertEqual(len(archive.infolist()), 3)

    def test_prefixed_archives_scan_the_directory_the_standard_library_reads(self):
        end_at = self.data.rfind(b'PK\x05\x06')
        body = self.data[:end_at]
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        record = b'PK\x06\x06' + struct.pack('<QHHIIQQQQ', 44, 45, 45, 0, 0, entries, entries, size, offset)
        locator = b'PK\x06\x07' + struct.pack('<IQI', 0, len(body), 1)
        plain = self.data
        zip64 = body + record + locator + self.data[end_at:]
        for label, archive, prefix in [('plain', plain, b'PREFIX'), ('plain-long', plain, b'P' * 70000),
                                       ('zip64', zip64, b'PREFIX'), ('zip64-long', zip64, b'P' * 70000)]:
            with self.subTest(label=label):
                prefixed = prefix + archive
                with patch.object(probe, 'MIN_METADATA_BUDGET', probe.ENTRY_OVERHEAD):
                    with self.assertRaises(probe.ProbeError) as rejected:
                        probe.admit_directory(io.BytesIO(prefixed), len(prefixed), 0)
                    self.assertEqual(rejected.exception.kind, 'capacity')
                    self.assertEqual(probe.admit_directory(io.BytesIO(prefixed), len(prefixed), 10 ** 6), 3)
                with zipfile.ZipFile(io.BytesIO(prefixed)) as opened:
                    self.assertEqual([info.filename for info in opened.infolist()][:1], ['classes.dex'])
                    opened.read('classes.dex')

    def test_zip64_record_with_extension_data_is_budgeted_like_the_standard_library_reads_it(self):
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        end_at = self.data.rfind(b'PK\x05\x06')
        body = self.data[:end_at]
        record = b'PK\x06\x06' + struct.pack('<QHHIIQQQQ', 44 + 9, 45, 45, 0, 0, entries, entries, size, offset) + bytes(9)
        locator = b'PK\x06\x07' + struct.pack('<IQI', 0, len(body), 1)
        extended = body + record + locator + self.data[end_at:]
        try:
            with zipfile.ZipFile(io.BytesIO(extended)) as archive:
                readable = len(archive.infolist())
        except zipfile.BadZipFile:
            readable = None
        with patch.object(probe, 'MIN_METADATA_BUDGET', probe.ENTRY_OVERHEAD):
            with self.assertRaises(probe.ProbeError) as rejected:
                probe.admit_directory(io.BytesIO(extended), len(extended), 0)
            self.assertEqual(rejected.exception.kind, 'capacity')
        self.assertEqual(probe.admit_directory(io.BytesIO(extended), len(extended), 10 ** 6), 3)
        target = Path(self.tmp.name) / 'extended.apk'
        target.write_bytes(extended)
        result = probe.run(target, 'classes', 'Alpha',
                           expected_sha256=hashlib.sha256(extended).hexdigest(),
                           max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        if readable is None:
            self.assertEqual(result['error']['kind'], 'input', result)
            self.assertEqual(result['dexes'], [])
        else:
            self.assertEqual(readable, 3)
            self.assertTrue(result['complete'], result)

    def test_directory_range_outside_the_file_is_an_input_error(self):
        broken = bytearray(self.data)
        struct.pack_into('<I', broken, broken.rfind(b'PK\x05\x06') + 12, 10 ** 7)
        self.apk.write_bytes(bytes(broken))
        result = probe.run(self.apk, 'classes', 'Alpha',
                           expected_sha256=hashlib.sha256(bytes(broken)).hexdigest(),
                           max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        self.assertEqual(result['error']['kind'], 'input')
        self.assertEqual(result['dexes'], [])

    def test_the_last_end_record_is_the_one_the_standard_library_selects(self):
        def agrees(data):
            entries, size, offset = probe.directory_record(io.BytesIO(data), len(data))
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                self.assertEqual(offset, archive.start_dir)
                self.assertEqual(len(archive.infolist()), entries)
            return entries, size, offset

        agrees(self.data)
        embedded = b'PK\x05\x06' + struct.pack('<HHHHIIH', 0, 0, 0, 0, 0, 0, 0) + b'trailing'
        with zipfile.ZipFile(self.apk, 'a') as archive:
            archive.comment = archive.comment + embedded
        commented = self.apk.read_bytes()
        self.assertEqual(agrees(commented), (0, 0, len(commented) - len(embedded)))
        result = probe.run(self.apk, 'classes', 'Alpha',
                           expected_sha256=hashlib.sha256(commented).hexdigest(),
                           max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        self.assertEqual(result['error']['kind'], 'input')
        conflicting = b'PK\x05\x06' + struct.pack('<HHHHIIH', 0, 0, 1, 1, 10 ** 6, 0, 0)
        data = self.data + conflicting
        with patch.object(zipfile.ZipFile, '__init__', lambda archive, *a, **k: self.fail('entry objects constructed')):
            with self.assertRaises(probe.ProbeError) as rejected:
                probe.admit_directory(io.BytesIO(data), len(data), 0)
        self.assertEqual(rejected.exception.kind, 'input')

    def test_zip64_locator_is_read_at_its_file_position_under_a_long_comment(self):
        entries, size, offset = probe.directory_record(io.BytesIO(self.data), len(self.data))
        end_at = self.data.rfind(b'PK\x05\x06')
        body = self.data[:end_at]
        record = b'PK\x06\x06' + struct.pack('<QHHIIQQQQ', 44, 45, 45, 0, 0, entries, entries, size, offset)
        locator = b'PK\x06\x07' + struct.pack('<IQI', 0, len(body), 1)
        end = bytearray(self.data[end_at:end_at + 22])
        for comment in (b'c' * 65535, b'c' * 65400):
            with self.subTest(comment=len(comment)):
                struct.pack_into('<H', end, 20, len(comment))
                zip64 = body + record + locator + bytes(end) + comment
                self.assertGreater(len(zip64), 22 + 65535)
                with zipfile.ZipFile(io.BytesIO(zip64)) as archive:
                    self.assertEqual(len(archive.infolist()), 3)
                    expected_start = archive.start_dir
                self.assertEqual(probe.directory_record(io.BytesIO(zip64), len(zip64))[2], expected_start)
                with patch.object(probe, 'MIN_METADATA_BUDGET', probe.ENTRY_OVERHEAD):
                    with self.assertRaises(probe.ProbeError) as rejected:
                        probe.admit_directory(io.BytesIO(zip64), len(zip64), 0)
                    self.assertEqual(rejected.exception.kind, 'capacity')
                self.assertEqual(probe.admit_directory(io.BytesIO(zip64), len(zip64), 10 ** 6), 3)

    def test_plain_archive_with_exactly_65535_entries_is_not_mistaken_for_zip64(self):
        for count in (65534, 65535, 65536):
            with self.subTest(count=count):
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_STORED) as archive:
                    for index in range(count):
                        archive.writestr('%05d' % index, b'')
                data = buffer.getvalue()
                self.assertEqual(len(zipfile.ZipFile(io.BytesIO(data)).infolist()), count)
                with patch.object(probe, 'MIN_METADATA_BUDGET', 10 ** 9):
                    self.assertEqual(probe.admit_directory(io.BytesIO(data), len(data), 0), count)

    def test_no_comment_archive_is_located_from_the_fixed_tail_like_the_standard_library(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_STORED) as archive:
            archive.writestr('classes.dex', b'dex\n035\0' + bytes(132))
        small = buffer.getvalue()
        local = small[:small.find(b'PK\x01\x02')]
        central = small[small.find(b'PK\x01\x02'):small.rfind(b'PK\x05\x06')]
        for target in (0x06054B50 - 1, 0x06054B50, 0x06054B50 + 1):
            with self.subTest(target=hex(target)):
                sparse = Path(self.tmp.name) / ('%d.apk' % target)
                with sparse.open('wb') as handle:
                    handle.write(local)
                    handle.seek(target)
                    handle.write(central)
                    handle.write(b'PK\x05\x06' + struct.pack('<HHHHIIH', 0, 0, 1, 1, len(central), target, 0))
                self.assertLess(sparse.stat().st_blocks * 512, 4 * 1024 * 1024)
                with zipfile.ZipFile(sparse) as archive:
                    self.assertEqual(len(archive.infolist()), 1)
                    expected_start = archive.start_dir
                with sparse.open('rb') as source:
                    self.assertEqual(probe.directory_record(source, sparse.stat().st_size)[2], expected_start)
                    source.seek(0)
                    self.assertEqual(probe.admit_directory(source, sparse.stat().st_size, 0), 1)

    def test_signature_in_the_last_bytes_without_a_full_record_is_an_input_error(self):
        end_at = self.data.rfind(b'PK\x05\x06')
        for cut in (10, 21):
            with self.subTest(cut=cut), self.assertRaises(probe.ProbeError) as rejected:
                probe.admit_directory(io.BytesIO(self.data[:end_at + cut]), end_at + cut, 0)
            self.assertEqual(rejected.exception.kind, 'input')

    def test_inconsistent_or_truncated_directories_are_input_errors(self):
        real = struct.unpack_from

        def inflated(fmt, data, at=0):
            fields = list(real(fmt, data, at))
            if fmt == '<HHHHIIH':
                fields[3] += 1
            return tuple(fields)

        with patch.object(probe.struct, 'unpack_from', inflated):
            with self.assertRaises(probe.ProbeError) as rejected:
                probe.admit_directory(io.BytesIO(self.data), len(self.data), 0)
        self.assertEqual(rejected.exception.kind, 'input')
        with self.assertRaises(probe.ProbeError) as rejected:
            probe.admit_directory(io.BytesIO(self.data[:-30]), len(self.data) - 30, 0)
        self.assertEqual(rejected.exception.kind, 'input')
        with self.assertRaises(probe.ProbeError) as rejected:
            junk = b'not a zip file at all' * 4
            probe.admit_directory(io.BytesIO(junk), len(junk), 0)
        self.assertEqual(rejected.exception.kind, 'input')


class OutputBudgetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.apk = Path(self.tmp.name) / 'sample.apk'
        payload = wrapper_dex(b'first')
        with zipfile.ZipFile(self.apk, 'w') as archive:
            archive.writestr('classes.dex', payload)
        self.backend = fake_backend()
        patcher = patch.object(probe, 'load_backend', return_value=self.backend)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_probe(self, **changes):
        options = dict(expected_sha256=hashlib.sha256(self.apk.read_bytes()).hexdigest(),
                       max_apk_bytes=100000, max_dex_bytes=1000, max_output_bytes=100000)
        options.update(changes)
        return probe.run(self.apk, 'classes', 'Long', **options)

    def test_escaped_size_matches_real_json_for_ordinary_text(self):
        samples = ['plain', '雨', 'a"b\\c\n\x00\x7f', '\U0001f600' * 3 + 'x' * 255 + '\U0001f600',
                   'e' * 600, '\ud800']
        for text in samples:
            with self.subTest(text=repr(text[:12])):
                self.assertEqual(probe.escaped_size(text, 10 ** 9),
                                 len(probe.encoded(text)), 'Preflight equals the encoded length')
        self.assertEqual(probe.escaped_size('雨' * 10, 2 + 60), 62)
        self.assertIsNone(probe.escaped_size('雨' * 10, 2 + 60 - 1))
        self.assertTrue(probe.row_fits({'name': 'a' * 10, 'dex': 0}, 12))
        self.assertFalse(probe.row_fits({'name': 'a' * 10, 'dex': 0}, 11))

    def test_long_class_names_accept_the_exact_budget_and_reject_one_byte_less(self):
        self.backend.classes = lambda _: ['Lx/' + 'Long' + '\U0001f600' * 200 + ';']
        low, high = 1, 100000
        self.assertTrue(self.run_probe(max_output_bytes=high)['complete'])
        while low < high:
            middle = (low + high) // 2
            if self.run_probe(max_output_bytes=middle)['complete']:
                high = middle
            else:
                low = middle + 1
        accepted = self.run_probe(max_output_bytes=low)
        self.assertTrue(accepted['complete'])
        self.assertEqual([c['name'] for c in accepted['classes']], ['x.' + 'Long' + '\U0001f600' * 200])
        rejected = self.run_probe(max_output_bytes=low - 1)
        self.assertFalse(rejected['complete'])
        self.assertEqual(rejected['error']['kind'], 'capacity')

    def test_over_budget_rows_never_build_their_json(self):
        self.backend.classes = lambda _: ['Lx/' + 'Long' + '\U0001f600' * 200 + ';']
        original = probe.encoded
        built = []

        def recording(value):
            built.append(value)
            return original(value)

        with patch.object(probe, 'encoded', recording):
            result = self.run_probe(max_output_bytes=1000)
        self.assertEqual(result['error']['kind'], 'capacity')
        self.assertFalse(any(isinstance(row, dict) and 'name' in row for row in built),
                         'An over-budget class row must be refused before JSON encoding')


class ReadDexTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.apk = Path(self.tmp.name) / 'members.apk'
        self.payloads = [('classes.dex', bytes(range(256)) * 300),
                         ('large.dex', bytes(range(256)) * 800),
                         ('classes2.dex', b'dex\n035\0' + bytes(700)),
                         ('classes3.dex', b'stored' * 40)]
        with zipfile.ZipFile(self.apk, 'w') as archive:
            archive.writestr(self.payloads[0][0], self.payloads[0][1], zipfile.ZIP_DEFLATED)
            archive.writestr(self.payloads[1][0], self.payloads[1][1], zipfile.ZIP_DEFLATED)
            archive.writestr(self.payloads[2][0], self.payloads[2][1], zipfile.ZIP_DEFLATED)
            archive.writestr(self.payloads[3][0], self.payloads[3][1], zipfile.ZIP_STORED)
        self.archive = zipfile.ZipFile(self.apk)
        self.addCleanup(self.archive.close)

    def entry(self, index, **changes):
        entry = copy.copy(self.archive.getinfo(self.payloads[index][0]))
        for name, value in changes.items():
            setattr(entry, name, value)
        return entry

    def read(self, index, allowed, **changes):
        return probe.read_dex(self.archive, self.entry(index, **changes), allowed)

    def test_decodes_real_compressed_data_to_the_expected_length(self):
        for index, (name, payload) in enumerate(self.payloads):
            with self.subTest(name=name):
                self.assertEqual(self.read(index, len(payload)), payload)
                self.assertEqual(len(self.read(index, len(payload) + 1)), len(payload))

    def test_accepts_exactly_the_limit_and_rejects_one_byte_more(self):
        size = len(self.payloads[0][1])
        self.assertEqual(len(self.read(0, size)), size)
        with self.assertRaises(probe.ProbeError) as rejected:
            self.read(0, size - 1)
        self.assertEqual(rejected.exception.kind, 'capacity')

    def test_entries_share_one_remaining_budget(self):
        first, second = (len(payload) for _, payload in self.payloads[:2])
        self.assertEqual(len(self.read(0, first + second)), first)
        self.assertEqual(len(self.read(1, first + second - first)), second)
        with self.assertRaises(probe.ProbeError) as rejected:
            self.read(1, first + second - first - 1)
        self.assertEqual(rejected.exception.kind, 'capacity')

    def test_length_and_stream_end_must_match_the_entry(self):
        for index, changes in [(0, dict(file_size=len(self.payloads[0][1]) + 1)),
                              (0, dict(compress_size=self.archive.getinfo('classes.dex').compress_size - 1)),
                              (0, dict(compress_size=self.archive.getinfo('classes.dex').compress_size + 1)),
                              (3, dict(compress_size=len(self.payloads[3][1]) + 1))]:
            with self.subTest(index=index, changes=changes), self.assertRaises(probe.ProbeError) as rejected:
                self.read(index, 10 ** 6, **changes)
            self.assertEqual(rejected.exception.kind, 'input')

    def test_output_limited_reads_cross_the_block_boundary_and_end_cleanly(self):
        for payload in [bytes(65537), bytes(range(256)) * 300, b'abc\n' * 17000]:
            with self.subTest(size=len(payload)):
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
                    archive.writestr('boundary.dex', payload, zipfile.ZIP_DEFLATED)
                buffer.seek(0)
                with zipfile.ZipFile(buffer) as archive:
                    entry = archive.getinfo('boundary.dex')
                    self.assertEqual(probe.read_dex(archive, entry, len(payload)), payload)
                    with self.assertRaises(probe.ProbeError) as rejected:
                        probe.read_dex(archive, entry, len(payload) - 1)
                    self.assertEqual(rejected.exception.kind, 'capacity')
        payload = self.payloads[1][1]
        self.assertGreater(len(payload), 65536)
        self.assertEqual(self.read(1, len(payload)), payload)

    def test_a_stream_that_ends_with_unconsumed_input_is_rejected(self):
        real = probe.zlib.decompressobj
        state = {}

        class EndedWithTail:
            def __init__(self, inner):
                self.inner = inner
                self.eof = False
                self.unconsumed_tail = b''
                self.unused_data = b''

            def decompress(self, data, limit):
                out = self.inner.decompress(data, limit)
                self.eof = self.inner.eof
                self.unused_data = self.inner.unused_data
                self.unconsumed_tail = b'tail' if self.eof else self.inner.unconsumed_tail
                state['calls'] = state.get('calls', 0) + 1
                return out

        def ended(wbits):
            return EndedWithTail(real(wbits))

        with patch.object(probe.zlib, 'decompressobj', ended):
            with self.assertRaises(probe.ProbeError) as rejected:
                self.read(0, 10 ** 6)
        self.assertEqual(rejected.exception.kind, 'input')
        self.assertLess(state['calls'], 10, 'The reader must stop instead of refeeding the tail')

    def test_digest_mismatch_is_an_input_error(self):
        with self.assertRaises(probe.ProbeError) as rejected:
            self.read(0, 10 ** 6, CRC=0)
        self.assertEqual(rejected.exception.kind, 'input')
        self.assertIn('CRC-32', str(rejected.exception))



if __name__ == '__main__':
    unittest.main()
