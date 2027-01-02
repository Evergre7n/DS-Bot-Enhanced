"""Build the Windows x64 Enhanced distribution from a fresh, pinned upstream release."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import struct
import tempfile

from release_inputs import (ARCHIVE, BASE_HASH, BASE_VERSION, NOTICES, PRODUCT, STAMP,
                            fingerprint_payload, payload_files, read_source, run, sha)

SLUG = 'Evergre7n/DS-Bot-Enhanced'
MODULES = 'node_modules/@deepseek-ai/dsh-'
PLUGIN = 'node_modules/ds-bot/'
SHELL = 'optional-electron-shell-patches/'
SHELL_VARIANTS = ('host-process.mjs', 'host.mjs', 'main.mjs', 'preload.cjs',
                  'shell.mjs', 'start-window.mjs', 'tray.mjs')
SHELL_COMMON = ('canonical-path.mjs', 'copy-tree.mjs', 'first-run.mjs', 'legacy.mjs', 'logs.mjs',
                'move-data.mjs', 'place.mjs', 'page-card.css', 'start/start.css')
SOURCE_PATHS = ('app/package.json', 'app/src', 'ds-bot', 'optional-dsh-runtime-patches',
                SHELL.rstrip('/'), *NOTICES)
SHELL_IMPORT = re.compile(
    r'''^[ \t]*(?:import\s+|(?:import|export)\s+[\w$*,{}\s]+?\s+from\s*)["'](\.{1,2}/[^"'\s]+)["']'''
    r'''|\b(?:import|require|new\s+URL)\s*\(\s*["'](\.{1,2}/[^"'\s]+)["']''',
    re.MULTILINE,
)
RUNTIME = {
    'patched-agent-loop': 'agent-loop',
    'patched-api-session-controller-server': 'api-session-controller',
    'patched-session-controller': 'api-session-controller',
    'patched-conversation': 'client-ui-conversation',
    'patched-ui-renderer': 'client-ui-renderer',
    'patched-session-persistence-jsonl': 'session-persistence-jsonl',
    'patched-session-query': 'session-query',
    'patched-util-values': 'util-values',
}
RUNTIME_FILES = {
    'optional-dsh-runtime-patches/patched-dsh-sandbox/lib/index.js': 'node_modules/@deepseek-ai/dsh-sandbox/lib/index.js',
    'optional-dsh-runtime-patches/patched-dsh-tool-fs-search/lib/index.js': 'node_modules/@deepseek-ai/dsh-tool-fs-search/lib/index.js',
    'optional-dsh-runtime-patches/patched-dsh-shutdown-drain/shutdown-drain.js': 'node_modules/@deepseek-ai/dsh/lib/shutdown-drain.js',
}
# Pinned text patches for third-party files that ship inside the upstream app.asar.
# Each JSON carries the exact base hash, the exact result hash and exact-once replacements.
TEXT_PATCHES = {
    'optional-dsh-runtime-patches/patched-playwright-core/coreBundle.host-guard.patch.json': 'node_modules/playwright-core/lib/coreBundle.js',
    'optional-dsh-runtime-patches/patched-voice-input/session.patch.json':
        MODULES + 'experimental-client-ui-voice-input/lib/client.js',
}

def apply_text_patch(raw, doc):
    if sha(raw) != doc['baseSHA256'] or len(raw) != doc['baseBytes']:
        raise ValueError('Text patch base drift: ' + doc['target'])
    text = raw.decode('utf-8')
    for rep in doc['replacements']:
        if text.count(rep['old']) != 1:
            raise ValueError('Text patch anchor not unique: ' + rep['label'])
        text = text.replace(rep['old'], rep['new'], 1)
    out = text.encode('utf-8')
    if sha(out) != doc['patchedSHA256'] or len(out) != doc['patchedBytes']:
        raise ValueError('Text patch result drift: ' + doc['target'])
    return out

def read_asar(file):
    raw = file.read_bytes()
    u, n, t, h = struct.unpack_from('<4I', raw)
    if u != 4 or n != t + 4 or t != 4 + ((h + 3) & ~3):
        raise ValueError('Unsupported ASAR header')
    return json.loads(raw[16:16+h]), memoryview(raw)[8+n:]

def entries(tree, prefix='', *, packed_only=True):
    for key, info in tree['files'].items():
        path = prefix + key
        if 'files' in info:
            yield from entries(info, path + '/', packed_only=packed_only)
        elif 'offset' in info or not packed_only:
            yield path, info

def get(blob, info):
    start = int(info['offset'])
    return blob[start:start + info['size']]

def integrity(data):
    step = 4 * 1024 * 1024
    return dict(algorithm='SHA256', hash=sha(data), blockSize=step,
                blocks=[sha(data[i:i+step]) for i in range(0, len(data), step)] or [sha(b'')])

def encode(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode()

def replace_files(file, changes, *, shell_additions=()):
    header, blob = read_asar(file)
    known = dict(entries(header))
    external = set()
    for key in sorted(changes.keys() - known.keys()):
        if key not in shell_additions and key != PLUGIN+'office.js' and not key.startswith((PLUGIN+'src/host/', PLUGIN+'src/shared/', MODULES+'agent-loop/lib/', MODULES+'api-session-controller/lib/', 'node_modules/@deepseek-ai/dsh/lib/')):
            raise ValueError('Unexpected addition: ' + key)
        parent = header
        *dirs, leaf = key.split('/')
        for folder in dirs:
            parent = parent['files'].setdefault(folder, {'files': {}})
        if leaf in parent['files']:
            old = parent['files'][leaf]
            # 仅放行显式允许的 unpacked 文本/脚本资产（内置 skills 与独立子进程 office.js），其余仍 fail-closed 拒绝
            if not old.get('unpacked') or not (key.startswith(PLUGIN+'src/host/skills/') or key == PLUGIN+'office.js'):
                raise ValueError('Refusing to replace unpacked file: ' + key)
            output = file.with_suffix('.asar.unpacked')/key
            if not output.is_file() or sha(output.read_bytes()) != old['integrity']['hash']:
                raise ValueError('Invalid unpacked base: '+key)
            output.write_bytes(changes[key])
            old.update(size=len(changes[key]),integrity=integrity(changes[key]))
            external.add(key)
            continue
        parent['files'][leaf] = {'offset': '0', 'size': 0}
    pieces = []
    offset = 0
    for key, info in entries(header):
        if key in changes:
            data = changes[key]
            info.update(size=len(data), integrity=integrity(data))
        else:
            data = get(blob, info)
            if len(data) != info['size']:
                raise ValueError(key)
        info['offset'] = str(offset)
        pieces.append(data)
        offset += len(data)
    head = json.dumps(header, separators=(',', ':'), ensure_ascii=False).encode()
    padded = (len(head) + 3) & ~3
    staging = file.with_suffix('.next')
    with staging.open('wb') as out:
        out.write(struct.pack('<4I', 4, 8+padded, 4+padded, len(head)))
        out.write(head)
        out.write(bytes(padded-len(head)))
        for data in pieces:
            out.write(data)
    check, source = read_asar(staging)
    remaining = set(changes) - external
    pos = 0
    for key, info in entries(check):
        data = get(source, info)
        if int(info['offset']) != pos or len(data) != info['size']:
            raise ValueError('Invalid ASAR index: '+key)
        pos += len(data)
        if key in remaining:
            if bytes(data) != changes[key] or integrity(data) != info['integrity']:
                raise ValueError(key)
            remaining.remove(key)
        elif info.get('integrity', {}).get('hash') and sha(data) != info['integrity']['hash']:
            raise ValueError('Base file hash failed: '+key)
    if remaining or pos != len(source):
        raise ValueError('Incomplete ASAR')
    os.replace(staging, file)
    print('Verified ASAR entries:', len(dict(entries(check))), 'overlays:', len(changes))

def module_bytes(source):
    return source.replace(b'\r\n', b'\n')


def shell_overlays(source, base_files, read_base):
    changes = {f'src/{name}': module_bytes(source[SHELL + name]) for name in SHELL_VARIANTS}
    changes.update({f'src/{name}': module_bytes(source[f'app/src/{name}']) for name in SHELL_COMMON})
    changes['src/updates.mjs'] = read_base('src/updates.mjs').replace(b'Fei2411/DS-Bot', SLUG.encode())
    queue = list(changes)
    visited = set()
    while queue:
        key = queue.pop()
        if key in visited or not key.endswith(('.mjs', '.cjs', '.js')):
            continue
        visited.add(key)
        data = changes[key] if key in changes else read_base(key)
        for match in SHELL_IMPORT.finditer(data.decode('utf-8')):
            request = (match[1] or match[2]).split('?', 1)[0].split('#', 1)[0]
            dependency = posixpath.normpath(posixpath.join(posixpath.dirname(key), request))
            if dependency not in changes and dependency not in base_files:
                if dependency.startswith('src/') and f'app/{dependency}' in source:
                    changes[dependency] = module_bytes(source[f'app/{dependency}'])
                elif dependency.startswith('src/') and SHELL + dependency[4:] in source:
                    changes[dependency] = module_bytes(source[SHELL + dependency[4:]])
                else:
                    raise ValueError(f'Missing desktop dependency: {key} -> {dependency}')
            if dependency in changes or dependency.startswith('src/'):
                queue.append(dependency)
    return changes


def overlay(source, revision, target, listing):
    archive = target / ARCHIVE
    head, data = read_asar(archive)
    records = dict(entries(head, packed_only=False))

    def before(key):
        if records[key].get('unpacked'):
            return archive.with_suffix('.asar.unpacked').joinpath(key).read_bytes()
        return bytes(get(data, records[key]))

    package = json.loads(before('package.json'))
    if package['version'] != BASE_VERSION:
        raise ValueError(f'Expected the clean {BASE_VERSION} base')
    manifest = json.loads(source['app/package.json'])
    version = manifest['version']
    for key in ['version', 'name', 'productName', 'author', 'homepage', 'desktopName', 'license']:
        package[key] = manifest[key]
    changes = {'package.json': encode(package)}
    shell_changes = shell_overlays(source, records, before)
    changes.update(shell_changes)
    for name in sorted(source):
        q = Path(name)
        if name.startswith('ds-bot/'):
            rel = name[7:]
            if not (rel.startswith(('src/host/', 'src/shared/', 'bin/')) or rel in
                    ['client.js','cordis.patch.yml','index.js','link.js','office.js','package.json','plugin.js','web-search.js']):
                continue
            key = PLUGIN + rel
        elif name in RUNTIME_FILES:
            key = RUNTIME_FILES[name]
        elif name.startswith('optional-dsh-runtime-patches/') and q.parent.name in RUNTIME and q.suffix == '.js':
            key = MODULES + RUNTIME[q.parent.name] + '/lib/' + q.name
        else:
            continue
        if key in changes:
            raise ValueError(key)
        changes[key] = module_bytes(source[name])
    for name in TEXT_PATCHES:
        doc = json.loads(source[name])
        key = doc['target']
        if key in changes or key != TEXT_PATCHES[name]:
            raise ValueError('Unexpected text patch target: ' + key)
        changes[key] = apply_text_patch(before(key), doc)
    if json.loads(changes[PLUGIN+'package.json'])['version'] != version:
        raise ValueError('Plugin version mismatch')
    for key in [PLUGIN+'client.js', PLUGIN+'src/host/resume.js', 'src/tray.mjs',
                MODULES+'agent-loop/lib/index.js', MODULES+'api-session-controller/lib/client.js']:
        if key not in changes or changes[key] == before(key):
            raise ValueError('Missing Enhanced overlay: '+key)
    office = target/'resources/app.asar.unpacked/node_modules/ds-bot/office.js'
    if not office.is_file():
        raise ValueError('Missing Office helper in unpacked base')
    data.release()
    replace_files(archive, changes, shell_additions=shell_changes.keys() - records.keys())
    (target/'resources/app-update.yml').write_text(
        'provider: github\nowner: Evergre7n\nrepo: DS-Bot-Enhanced\nupdaterCacheDirName: dsbot-enhanced-updater\n',
        encoding='utf8',newline='\n')
    for name, installed_name in NOTICES.items():
        (target / installed_name).write_bytes(source[name])
    (target/'DS Bot.exe').rename(target/(PRODUCT+'.exe'))
    installed = payload_files(listing)
    fingerprint, _ = fingerprint_payload(target, installed)
    (target / STAMP).write_bytes(encode(dict(product=PRODUCT, version=version, base=BASE_VERSION,
        installerSHA256=BASE_HASH, sourceRevision=revision, listingSHA256=sha(listing),
        payloadSHA256=fingerprint, overlays={k:sha(v) for k,v in sorted(changes.items())})))
    return version

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--installer',type=Path,required=True)
    parser.add_argument('--sevenzip',type=Path,required=True)
    parser.add_argument('--stage',type=Path,required=True)
    args = parser.parse_args()
    revision, source = read_source(Path(__file__).resolve().parents[2], SOURCE_PATHS)
    with args.installer.open('rb') as src:
        if hashlib.file_digest(src,'sha256').hexdigest()!=BASE_HASH:
            raise ValueError('Incorrect upstream installer')
    stage = args.stage.resolve()
    stage.mkdir(parents=True,exist_ok=False)
    tool = str(args.sevenzip.resolve())
    with tempfile.TemporaryDirectory(dir=stage.parent) as work:
        run([tool,'e','-y',str(args.installer.resolve()),'$PLUGINSDIR\\app-64.7z'],work)
        run([tool,'x','-y','-o'+str(stage),'app-64.7z'],work)
        listing = run([tool,'l','-slt','-ba','-sccUTF-8','app-64.7z'],work)
        (stage.parent/(stage.name+'.files')).write_bytes(listing)
    print('Ready', overlay(source, revision, stage, listing), 'from', revision)

if __name__=='__main__':
    main()
