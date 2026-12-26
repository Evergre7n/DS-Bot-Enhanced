"""Build a files-only upgrade archive (no executables) from an assembled Windows stage.

Devices that enforce the Defender ASR rule "Block executable files from running unless they meet a prevalence,
age or trusted list criterion" refuse to start a freshly built, unsigned Setup.exe. Every Enhanced release keeps
the upstream DS Bot executables byte-for-byte (the Electron shell only changes its file name), so an existing
installation can be upgraded by replacing the non-executable files that differ from the pinned upstream base.

The archive contains exactly the staged files whose size or CRC-32 differs from the pinned upstream archive listing,
plus the Enhanced notices and stamp. Executables are never included; the build fails if one would be required.
"""
import argparse
import json
from pathlib import Path, PureWindowsPath
import re
import zipfile
import zlib

from installer import verify_stage
from release_inputs import ADDED_FILES, STAMP, sha, stage_file

MANIFEST = 'Enhanced-overlay.json'
EXECUTABLE_SUFFIXES = ('.exe', '.dll', '.node', '.com', '.bat', '.cmd', '.ps1', '.msi', '.scr')
FIXED_TIME = (2020, 1, 1, 0, 0, 0)


def listing_records(listing):
    """Map case-folded POSIX payload path -> (path, size, crc32) from a `7z l -slt` listing."""
    records = {}
    for record in re.split(r'\n[ \t]*\n', listing.decode('utf-8-sig').replace('\r\n', '\n')):
        attrs = dict(line.split(' = ', 1) for line in record.splitlines() if ' = ' in line)
        if 'Path' not in attrs or attrs.get('Folder') == '+' or attrs.get('Attributes', '').startswith('D'):
            continue
        name = PureWindowsPath(attrs['Path']).as_posix()
        crc = attrs.get('CRC', '')
        size = attrs.get('Size', '')
        records[name.casefold()] = (name, int(size) if size.isdigit() else None,
                                    int(crc, 16) if re.fullmatch(r'[0-9A-Fa-f]{8}', crc) else None)
    return records


def crc32_file(path):
    value = 0
    with path.open('rb') as file:
        while chunk := file.read(1 << 20):
            value = zlib.crc32(chunk, value)
    return value & 0xFFFFFFFF


def overlay_files(stage, items, listing):
    """Return the sorted payload names that an existing install must receive; refuse executables."""
    records = listing_records(listing)
    changed = []
    for name in items:
        path = stage_file(stage, name)
        base = records.get(name.casefold())
        if name == STAMP or name in ADDED_FILES or base is None:
            differs = True
        else:
            _, size, crc = base
            actual = path.stat().st_size
            if size == 0 and crc is None:
                # 7-Zip 对空文件不输出 CRC：同为空文件即视为未变
                differs = actual != 0
            else:
                differs = size is None or crc is None or actual != size or crc32_file(path) != crc
        if not differs:
            continue
        if name.casefold().endswith(EXECUTABLE_SUFFIXES):
            # 产品主程序只是上游 DS Bot.exe 改名，字节不变，已有安装本就具备；其余可执行文件变化则拒绝出包
            if name in ADDED_FILES:
                continue
            raise ValueError('Overlay would need an executable: ' + name)
        changed.append(name)
    return sorted(changed)


def build_overlay(stage, out):
    stage = stage.resolve()
    stamp = json.loads(stage_file(stage, STAMP).read_bytes())
    items, _, stamp_hash = verify_stage(stage, stamp.get('version'), stamp.get('sourceRevision'))
    listing = (stage.parent / (stage.name + '.files')).read_bytes()
    names = overlay_files(stage, items, listing)
    if 'resources/app.asar' not in names or STAMP not in names:
        raise ValueError('Overlay is missing the Enhanced application archive or stamp')
    files = {}
    for name in names:
        files[name] = sha(stage_file(stage, name).read_bytes())
    manifest = dict(product=stamp['product'], version=stamp['version'], base=stamp['base'],
                    sourceRevision=stamp['sourceRevision'], stampSHA256=stamp_hash, files=files,
                    requires='an existing DS Bot Enhanced installation (any version); quit it before extracting')
    tmp = out.with_name(out.name + '.part')
    with zipfile.ZipFile(tmp, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in names:
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            with stage_file(stage, name).open('rb') as src, archive.open(info, 'w', force_zip64=True) as dst:
                while chunk := src.read(1 << 20):
                    dst.write(chunk)
        info = zipfile.ZipInfo(MANIFEST, FIXED_TIME)
        info.compress_type = zipfile.ZIP_DEFLATED
        archive.writestr(info, json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    with zipfile.ZipFile(tmp) as check:
        bad = check.testzip()
        if bad is not None:
            raise ValueError('Corrupt overlay member: ' + bad)
        if sorted(n for n in check.namelist() if n != MANIFEST) != names:
            raise ValueError('Overlay member list mismatch')
    tmp.replace(out)
    return manifest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    manifest = build_overlay(args.stage, args.out.resolve())
    print('Overlay', manifest['version'], 'files:', len(manifest['files']), '->', args.out)


if __name__ == '__main__':
    main()
