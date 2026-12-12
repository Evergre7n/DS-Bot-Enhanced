"""Build the Windows x64 Enhanced distribution from a fresh, pinned upstream release."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile

BASE_HASH = 'b07772b7057ada254092c33e163da4f5dda9b6e3f295343e72fb6a634a5054b4'
PRODUCT = 'DS Bot Enhanced'
SLUG = 'Evergre7n/DS-Bot-Enhanced'
MODULES = 'node_modules/@deepseek-ai/dsh-'
PLUGIN = 'node_modules/ds-bot/'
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

def sha(data):
    return hashlib.sha256(data).hexdigest()

def read_asar(file):
    raw = file.read_bytes()
    u, n, t, h = struct.unpack_from('<4I', raw)
    if u != 4 or n != t + 4 or t != 4 + ((h + 3) & ~3):
        raise ValueError('Unsupported ASAR header')
    return json.loads(raw[16:16+h]), memoryview(raw)[8+n:]

def entries(tree, prefix=''):
    for key, info in tree['files'].items():
        path = prefix + key
        if 'files' in info:
            yield from entries(info, path + '/')
        elif 'offset' in info:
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

def replace_files(file, changes):
    header, blob = read_asar(file)
    known = dict(entries(header))
    external = set()
    for key in sorted(changes.keys() - known.keys()):
        if not key.startswith((PLUGIN+'src/host/', PLUGIN+'src/shared/', MODULES+'agent-loop/lib/', MODULES+'api-session-controller/lib/')):
            raise ValueError('Unexpected addition: ' + key)
        parent = header
        *dirs, leaf = key.split('/')
        for folder in dirs:
            parent = parent['files'].setdefault(folder, {'files': {}})
        if leaf in parent['files']:
            old = parent['files'][leaf]
            if not old.get('unpacked') or not key.startswith(PLUGIN+'src/host/skills/'):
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

def run(cmd, cwd):
    return subprocess.run(cmd, check=True, capture_output=True, cwd=cwd,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=85).stdout

def overlay(repo, target):
    archive = target/'resources/app.asar'
    head, data = read_asar(archive)
    records = dict(entries(head))
    def before(key):
        return bytes(get(data, records[key]))
    package = json.loads(before('package.json'))
    if package['version'] != '0.3.10':
        raise ValueError('Expected the clean 0.3.10 base')
    manifest = json.loads((repo/'app/package.json').read_bytes())
    version = manifest['version']
    for key in ['version', 'name', 'productName', 'author', 'homepage', 'desktopName']:
        package[key] = manifest[key]
    changes = {'package.json': encode(package)}
    tracked = run(['git','ls-files','-z','--','ds-bot','optional-dsh-runtime-patches','optional-electron-shell-patches'],repo)
    for name in sorted(tracked.decode().split('\0')):
        if not name:
            continue
        q = repo/name
        if q.is_symlink() or not q.resolve().is_relative_to(repo):
            raise ValueError(name)
        if name.startswith('ds-bot/'):
            rel = name[7:]
            if not (rel.startswith(('src/host/', 'src/shared/', 'bin/')) or rel in
                    ['client.js','cordis.patch.yml','index.js','link.js','package.json','plugin.js','web-search.js']):
                continue
            key = PLUGIN + rel
        elif name.startswith('optional-electron-shell-patches/') and q.suffix in ('.mjs','.cjs'):
            key = 'src/' + q.name
        elif name.startswith('optional-dsh-runtime-patches/') and q.parent.name in RUNTIME and q.suffix == '.js':
            key = MODULES + RUNTIME[q.parent.name] + '/lib/' + q.name
        else:
            continue
        if key in changes:
            raise ValueError(key)
        changes[key] = q.read_bytes().replace(b'\r\n',b'\n')
    for name in ['legacy','place','first-run']:
        key = 'src/'+name+'.mjs'
        changes[key] = (repo/'app'/key).read_bytes().replace(b'\r\n',b'\n')
    changes['src/updates.mjs'] = before('src/updates.mjs').replace(b'Fei2411/DS-Bot', SLUG.encode())
    if json.loads(changes[PLUGIN+'package.json'])['version'] != version:
        raise ValueError('Plugin version mismatch')
    for key in [PLUGIN+'client.js', PLUGIN+'src/host/resume.js', 'src/tray.mjs',
                MODULES+'agent-loop/lib/index.js', MODULES+'api-session-controller/lib/client.js']:
        if key not in changes or changes[key] == before(key):
            raise ValueError('Missing Enhanced overlay: '+key)
    office = target/'resources/app.asar.unpacked/node_modules/ds-bot/office.js'
    if office.read_bytes().replace(b'\r\n',b'\n') != (repo/'ds-bot/office.js').read_bytes().replace(b'\r\n',b'\n'):
        raise ValueError('Unexpected Office helper version')
    replace_files(archive, changes)
    (target/'resources/app-update.yml').write_text(
        'provider: github\nowner: Evergre7n\nrepo: DS-Bot-Enhanced\nupdaterCacheDirName: dsbot-enhanced-updater\n',
        encoding='utf8',newline='\n')
    for name in ['LICENSE','NOTICE','MODIFICATIONS.md']:
        (target/(name+'.txt' if '.' not in name else name)).write_bytes((repo/name).read_bytes())
    (target/'DS Bot.exe').rename(target/(PRODUCT+'.exe'))
    (target/'Enhanced.json').write_bytes(encode(dict(product=PRODUCT, version=version, base='0.3.10',
        installerSHA256=BASE_HASH, overlays={k:sha(v) for k,v in sorted(changes.items())})))
    return version

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--installer',type=Path,required=True)
    parser.add_argument('--sevenzip',type=Path,required=True)
    parser.add_argument('--stage',type=Path,required=True)
    args = parser.parse_args()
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
    print('Ready', overlay(Path(__file__).resolve().parents[2],stage))

if __name__=='__main__':
    main()
