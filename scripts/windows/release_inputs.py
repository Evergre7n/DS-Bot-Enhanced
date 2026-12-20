"""Source and installed-file inventory for the Windows overlay release."""

import hashlib
from io import BytesIO
import os
from pathlib import PureWindowsPath
import re
import subprocess
import tarfile

BASE_VERSION = '0.3.10'
BASE_HASH = 'b07772b7057ada254092c33e163da4f5dda9b6e3f295343e72fb6a634a5054b4'
PRODUCT = 'DS Bot Enhanced'
SETUP_INPUTS = ('app/package.json', 'app/assets/icon.ico', 'scripts/windows/setup.nsi')
ARCHIVE = 'resources/app.asar'
STAMP = 'Enhanced.json'
NOTICES = {
    'LICENSE': 'LICENSE.txt',
    'NOTICE': 'NOTICE.txt',
    'MODIFICATIONS.md': 'MODIFICATIONS.md',
    'ENHANCED-NOTICE.md': 'ENHANCED-NOTICE.md',
    'LICENSE-Banthropic.txt': 'LICENSE-Banthropic.txt',
    'LICENSE-Banthropic.zh-CN.txt': 'LICENSE-Banthropic.zh-CN.txt',
}
ADDED_FILES = (f'{PRODUCT}.exe', *NOTICES.values())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run(cmd, cwd):
    return subprocess.run(cmd, check=True, capture_output=True, cwd=cwd,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=85).stdout


def read_source(repo, paths, *, run_command=run):
    revision = run_command(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], repo).decode('ascii').strip()
    archive = run_command(['git', 'archive', '--format=tar', revision, '--', *paths], repo)
    source = {}
    with tarfile.open(fileobj=BytesIO(archive), mode='r:') as tree:
        for member in tree:
            if member.isdir():
                continue
            if not member.isfile() or member.name in source:
                raise ValueError('Unexpected source member: ' + member.name)
            source[member.name] = tree.extractfile(member).read()
    return revision, source


def payload_files(listing, *, minimum=6500):
    names = {}
    for record in re.split(r'\n[ \t]*\n', listing.decode('utf-8-sig').replace('\r\n', '\n')):
        attrs = dict(line.split(' = ', 1) for line in record.splitlines() if ' = ' in line)
        if 'Path' not in attrs or attrs.get('Folder') == '+' or attrs.get('Attributes', '').startswith('D'):
            continue
        name = PureWindowsPath(attrs['Path'])
        if name.anchor or not name.parts or '..' in name.parts:
            raise ValueError('Invalid payload name: ' + attrs['Path'])
        normalized = name.as_posix()
        folded = normalized.casefold()
        if folded in names:
            raise ValueError('Duplicate Windows payload name: ' + normalized)
        names[folded] = normalized
    if names.pop('ds bot.exe', None) != 'DS Bot.exe' or names.get(ARCHIVE) != ARCHIVE:
        raise ValueError('Incomplete Windows runtime manifest')
    for name in (*ADDED_FILES, STAMP):
        if name.casefold() in names:
            raise ValueError('Conflicting Enhanced payload name: ' + name)
    if len(names) + len(ADDED_FILES) + 1 < minimum:
        raise ValueError('Incomplete Windows runtime manifest')
    return sorted([*names.values(), *ADDED_FILES])


def stage_file(stage, name):
    path = stage / name
    if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(stage):
        raise ValueError('Missing or invalid staged file: ' + name)
    return path


def fingerprint_payload(stage, items):
    digest = hashlib.sha256()
    size = 0
    for name in sorted(items):
        path = stage_file(stage, name)
        with path.open('rb') as file:
            digest.update(name.encode('utf-8') + b'\0')
            digest.update(hashlib.file_digest(file, 'sha256').digest())
            size += os.fstat(file.fileno()).st_size
    return digest.hexdigest(), size
