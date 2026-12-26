"""Tests for the files-only upgrade archive used on devices that block new unsigned installers."""
from pathlib import Path
import tempfile
import unittest
import zlib

from overlay_zip import listing_records, overlay_files
from release_inputs import PRODUCT, STAMP


def record(name, data):
    # 7-Zip prints an empty CRC for empty files
    crc = f'{zlib.crc32(data) & 0xFFFFFFFF:08X}' if data else ''
    return f'Path = {name}\r\nSize = {len(data)}\r\nCRC = {crc}\r\nAttributes = A'


class OverlayTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.stage = Path(temp.name).resolve() / 'payload'
        self.base = {
            'DS Bot.exe': b'upstream shell',
            'resources\\app.asar': b'upstream archive',
            'resources\\app-update.yml': b'owner: upstream',
            'locales\\en-US.pak': b'unchanged',
            'ffmpeg.dll': b'upstream library',
            'python\\Lib\\empty\\__init__.py': b'',
        }
        self.listing = '\r\n\r\n'.join(record(k, v) for k, v in self.base.items()).encode()
        staged = {
            f'{PRODUCT}.exe': b'upstream shell',
            'resources/app.asar': b'enhanced archive',
            'resources/app-update.yml': b'owner: Evergre7n',
            'locales/en-US.pak': b'unchanged',
            'ffmpeg.dll': b'upstream library',
            'python/Lib/empty/__init__.py': b'',
            'LICENSE.txt': b'license',
            STAMP: b'{}',
        }
        for name, data in staged.items():
            path = self.stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.items = sorted(staged)

    def test_listing_records_carry_size_and_crc(self):
        records = listing_records(self.listing)
        name, size, crc = records['resources/app.asar']
        self.assertEqual((name, size, crc), ('resources/app.asar', 16, zlib.crc32(b'upstream archive') & 0xFFFFFFFF))

    def test_only_changed_non_executable_files_and_notices_are_shipped(self):
        names = overlay_files(self.stage, self.items, self.listing)
        self.assertEqual(names, sorted(['resources/app.asar', 'resources/app-update.yml', 'LICENSE.txt', STAMP]))
        self.assertNotIn(f'{PRODUCT}.exe', names)
        self.assertNotIn('locales/en-US.pak', names)
        self.assertNotIn('python/Lib/empty/__init__.py', names)

    def test_empty_file_that_gained_content_is_shipped(self):
        (self.stage / 'python/Lib/empty/__init__.py').write_bytes(b'x = 1')
        self.assertIn('python/Lib/empty/__init__.py', overlay_files(self.stage, self.items, self.listing))

    def test_changed_executable_payload_is_refused(self):
        (self.stage / 'ffmpeg.dll').write_bytes(b'patched library')
        with self.assertRaisesRegex(ValueError, 'Overlay would need an executable: ffmpeg.dll'):
            overlay_files(self.stage, self.items, self.listing)

    def test_same_size_content_change_is_detected_by_crc(self):
        (self.stage / 'locales/en-US.pak').write_bytes(b'unchangeD')
        self.assertIn('locales/en-US.pak', overlay_files(self.stage, self.items, self.listing))


if __name__ == '__main__':
    unittest.main()
