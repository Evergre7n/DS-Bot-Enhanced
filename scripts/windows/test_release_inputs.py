import json
from io import BytesIO
from pathlib import Path
import tarfile
import tempfile
import unittest

from assemble import (PLUGIN, RUNTIME, RUNTIME_FILES, SHELL, SHELL_COMMON, SHELL_VARIANTS, TEXT_PATCHES,
                      apply_text_patch, integrity, read_asar, replace_files, shell_overlays)
from installer import verify_stage
from release_inputs import (ARCHIVE, BASE_HASH, BASE_VERSION, PRODUCT, STAMP, fingerprint_payload,
                            payload_files, read_source, sha)


def listing_for(*names):
    return '\r\n\r\n'.join('Path = ' + name + '\r\nAttributes = A' for name in names).encode()


class SourceTest(unittest.TestCase):
    def test_archive_uses_one_immutable_revision(self):
        revision = 'a' * 40
        path = 'app/package.json'
        contents = b'{"version":"18.44.0"}'
        archive = BytesIO()
        with tarfile.open(fileobj=archive, mode='w') as tar:
            file = tarfile.TarInfo(path)
            file.size = len(contents)
            tar.addfile(file, BytesIO(contents))
        results = iter([(revision + '\n').encode(), archive.getvalue()])
        calls = []

        def git(args, cwd):
            calls.append(args)
            return next(results)

        self.assertEqual(read_source(Path('.'), [path], run_command=git), (revision, {path: contents}))
        self.assertEqual(calls[1], ['git', 'archive', '--format=tar', revision, '--', path])


class ShellOverlayTest(unittest.TestCase):
    def setUp(self):
        self.source = {SHELL + name: b'export {}\r\n' for name in SHELL_VARIANTS}
        self.source.update({f'app/src/{name}': b'export {}\r\n' for name in SHELL_COMMON})
        self.source['app/src/main.mjs'] = b'this is the development entry point'
        self.source['app/src/unused.mjs'] = b'export {}'
        self.base = {
            'src/updates.mjs': b'const owner = "Fei2411/DS-Bot"',
            'src/inherited.mjs': b'export { fresh } from "./new/helper.mjs"',
        }
        self.source[SHELL + 'main.mjs'] = b'import {\n  fresh,\n} from "./inherited.mjs"\n'

    def test_package_new_reachable_module_without_replacing_inherited_sources(self):
        self.source['app/src/new/helper.mjs'] = b'export const fresh = true\r\n'
        self.source['app/src/inherited.mjs'] = b'this is the development module'
        changes = shell_overlays(self.source, self.base, self.base.__getitem__)
        self.assertEqual(changes['src/main.mjs'], self.source[SHELL + 'main.mjs'])
        self.assertEqual(changes['src/new/helper.mjs'], b'export const fresh = true\n')
        self.assertIn('src/move-data.mjs', changes)
        self.assertNotIn('src/inherited.mjs', changes)
        self.assertNotIn('src/unused.mjs', changes)

    def test_generated_theme_sheets_replace_the_inherited_versions(self):
        self.source['app/src/new/helper.mjs'] = b'export {}'
        for name in ('page-card.css', 'start/start.css'):
            self.base['src/' + name] = b'body{color:red}'
            self.source['app/src/' + name] = b'body{color:blue}\r\n'
        changes = shell_overlays(self.source, self.base, self.base.__getitem__)
        for name in ('page-card.css', 'start/start.css'):
            self.assertEqual(changes['src/' + name], b'body{color:blue}\n')

    def test_missing_transitive_module_fails(self):
        with self.assertRaisesRegex(ValueError, 'src/inherited.mjs -> src/new/helper.mjs'):
            shell_overlays(self.source, self.base, self.base.__getitem__)

    def test_current_stdio_capture_replaces_the_pinned_desktop_copy(self):
        self.source[SHELL + 'main.mjs'] = b'import { captureStdio } from "./logs.mjs"\n'
        self.source['app/src/logs.mjs'] = b'export const captureStdio = "current"\r\n'
        self.base['src/logs.mjs'] = b'export const captureStdio = "pinned"\n'
        changes = shell_overlays(self.source, self.base, self.base.__getitem__)
        self.assertEqual(changes['src/logs.mjs'], b'export const captureStdio = "current"\n')


class StageTest(unittest.TestCase):
    def setUp(self):
        stage_dir = tempfile.TemporaryDirectory()
        self.addCleanup(stage_dir.cleanup)
        self.stage = Path(stage_dir.name).resolve() / 'payload'
        self.stage.mkdir()
        self.listing = listing_for('DS Bot.exe', 'resources\\app.asar', 'resources\\app-update.yml')
        self.sidecar = self.stage.with_suffix('.files')
        self.sidecar.write_bytes(self.listing)
        self.items = payload_files(self.listing, minimum=1)
        for item in self.items:
            file = self.stage / item
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'pinned payload')
        self.version = '18.44.0'
        self.revision = 'a' * 40
        fingerprint, _ = fingerprint_payload(self.stage, self.items)
        self.stamp = self.stage / STAMP
        self.stamp.write_text(json.dumps(dict(
            product=PRODUCT, version=self.version, base=BASE_VERSION, installerSHA256=BASE_HASH,
            sourceRevision=self.revision, listingSHA256=sha(self.listing), payloadSHA256=fingerprint,
        )), encoding='utf-8')

    def test_installed_licenses_and_credits(self):
        expected = {'LICENSE.txt', 'NOTICE.txt', 'MODIFICATIONS.md', 'ENHANCED-NOTICE.md',
                    'LICENSE-Banthropic.txt', 'LICENSE-Banthropic.zh-CN.txt'}
        self.assertTrue(expected.issubset(self.items))
        root = Path(__file__).resolve().parents[2]
        filename = 'LICENSE-Banthropic.txt'
        self.assertEqual((root / filename).read_bytes(), (root / 'ds-bot' / filename).read_bytes())

    def test_verifies_unchanged_stage_and_returns_actual_size(self):
        items, size, stamp_hash = verify_stage(self.stage, self.version, self.revision, minimum=1)
        self.assertEqual(items, sorted([*self.items, STAMP]))
        self.assertEqual(size, sum((self.stage / item).stat().st_size for item in items))
        self.assertEqual(stamp_hash, sha(self.stamp.read_bytes()))

    def test_rejects_same_version_from_different_revision(self):
        with self.assertRaisesRegex(ValueError, 'different release inputs'):
            verify_stage(self.stage, self.version, 'b' * 40, minimum=1)

    def test_rejects_changed_listing(self):
        self.sidecar.write_bytes(self.listing + b'\n')
        with self.assertRaisesRegex(ValueError, 'manifest changed'):
            verify_stage(self.stage, self.version, self.revision, minimum=1)

    def test_rejects_changed_payload_at_same_size(self):
        (self.stage / ARCHIVE).write_bytes(b'forged payload')
        with self.assertRaisesRegex(ValueError, 'runtime changed'):
            verify_stage(self.stage, self.version, self.revision, minimum=1)

    def test_rejects_duplicate_windows_payload_names(self):
        with self.assertRaisesRegex(ValueError, 'Duplicate Windows payload name'):
            payload_files(listing_for('DS Bot.exe', 'resources\\app.asar', 'RESOURCES/APP.ASAR'), minimum=1)

    def test_all_runtime_patches_are_mapped(self):
        root = Path(__file__).resolve().parents[2]
        patch_root = root / 'optional-dsh-runtime-patches'
        js_files = sorted(p.relative_to(root).as_posix() for p in patch_root.rglob('*.js'))
        self.assertGreaterEqual(len(js_files), 17)
        for rel in js_files:
            q = Path(rel)
            mapped = (rel in RUNTIME_FILES) or (q.parent.name in RUNTIME)
            self.assertTrue(mapped, f'Unmapped runtime patch: {rel}')

    def test_text_patches_are_pinned_and_reject_drift(self):
        root = Path(__file__).resolve().parents[2]
        found = sorted(p.relative_to(root).as_posix() for p in (root / 'optional-dsh-runtime-patches').rglob('*.patch.json'))
        self.assertEqual(found, sorted(TEXT_PATCHES))
        for rel in TEXT_PATCHES:
            doc = json.loads((root / rel).read_text(encoding='utf-8'))
            self.assertEqual(doc['target'], TEXT_PATCHES[rel])
            self.assertEqual(doc['target'], {
                'playwright-core': 'node_modules/playwright-core/lib/coreBundle.js',
                '@deepseek-ai/dsh-experimental-client-ui-voice-input':
                    'node_modules/@deepseek-ai/dsh-experimental-client-ui-voice-input/lib/client.js',
            }[doc['package']])
            self.assertEqual(len(doc['baseSHA256']), 64)
            self.assertGreaterEqual(len(doc['replacements']), 1)
            with self.assertRaisesRegex(ValueError, 'base drift'):
                apply_text_patch(b'not the pinned base', doc)
        base = b'alpha ONE beta TWO gamma'
        want = b'alpha 1 beta 2 gamma'
        fake = dict(target='node_modules/playwright-core/x.js', baseSHA256=sha(base), baseBytes=len(base),
                    patchedSHA256=sha(want), patchedBytes=len(want),
                    replacements=[dict(label='one', old='ONE', new='1'), dict(label='two', old='TWO', new='2')])
        self.assertEqual(apply_text_patch(base, fake), want)
        dup = b'ONE ONE TWO'
        fake_dup = dict(fake, baseSHA256=sha(dup), baseBytes=len(dup))
        with self.assertRaisesRegex(ValueError, 'not unique'):
            apply_text_patch(dup, fake_dup)

    def test_unpacked_sidecar_version_guard_and_uninstaller_cleanup(self):
        root = Path(__file__).resolve().parents[2]
        nsi = (root / 'scripts/windows/setup.nsi').read_text(encoding='utf-8')
        self.assertIn('RMDir /r "$INSTDIR\\resources\\host-unpacked"', nsi)
        self.assertIn('Delete "$INSTDIR\\runtime\\node.exe"', nsi)
        hp = (root / 'optional-electron-shell-patches/host-process.mjs').read_text(encoding='utf-8')
        self.assertIn('const unpackedFresh =', hp)
        self.assertIn('const useNativeNode = Boolean(nativeNode && unpackedFresh)', hp)

    def test_replace_files_updates_unpacked_office_js_and_rejects_other_unpacked(self):
        import struct
        with tempfile.TemporaryDirectory() as td:
            res = Path(td) / 'resources'
            res.mkdir()
            asar = res / 'app.asar'
            unpacked = res / 'app.asar.unpacked'
            old_office = b'console.log("old-office")\n'
            new_office = b'console.log("new-office-4992-4994")\n'
            other_bin = b'native-bin'
            (unpacked / PLUGIN / 'src/host').mkdir(parents=True)
            (unpacked / PLUGIN / 'office.js').write_bytes(old_office)
            (unpacked / PLUGIN / 'src/host/other.node').write_bytes(other_bin)
            packed_pkg = b'{"version":"0.3.10"}\n'
            header = {
                'files': {
                    'package.json': {'offset': '0', 'size': len(packed_pkg), 'integrity': integrity(packed_pkg)},
                    'node_modules': {'files': {'ds-bot': {'files': {
                        'office.js': {'unpacked': True, 'size': len(old_office), 'integrity': integrity(old_office)},
                        'src': {'files': {'host': {'files': {
                            'other.node': {'unpacked': True, 'size': len(other_bin), 'integrity': integrity(other_bin)},
                        }}}},
                    }}}},
                },
            }
            head = json.dumps(header, separators=(',', ':')).encode('utf-8')
            padded = (len(head) + 3) & ~3
            asar.write_bytes(struct.pack('<4I', 4, 8 + padded, 4 + padded, len(head)) + head + bytes(padded - len(head)) + packed_pkg)

            # 允许更新 unpacked office.js 并同步刷新 asar 元数据
            replace_files(asar, {PLUGIN + 'office.js': new_office})
            self.assertEqual((unpacked / PLUGIN / 'office.js').read_bytes(), new_office)
            chk, _ = read_asar(asar)
            ent = chk['files']['node_modules']['files']['ds-bot']['files']['office.js']
            self.assertEqual(ent['size'], len(new_office))
            self.assertEqual(ent['integrity'], integrity(new_office))

            # 其余 unpacked 资产依然 fail-closed 拒绝覆写
            with self.assertRaisesRegex(ValueError, 'Refusing to replace unpacked file'):
                replace_files(asar, {PLUGIN + 'src/host/other.node': b'tampered'})
            with self.assertRaisesRegex(ValueError, 'Unexpected addition'):
                replace_files(asar, {'other.node': b'tampered'})


if __name__ == '__main__':
    unittest.main()
