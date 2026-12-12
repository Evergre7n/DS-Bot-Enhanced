"""Compile per-user NSIS setup from the pinned archive member list."""
from pathlib import Path, PureWindowsPath
import argparse
import hashlib
import json
import os
import subprocess
import tempfile

from release_inputs import (BASE_HASH, BASE_VERSION, PRODUCT, SETUP_INPUTS, STAMP,
                            fingerprint_payload, payload_files, read_source, sha, stage_file)

def literal(name):
    if '"' in name or '\n' in name or '\r' in name:
        raise ValueError(name)
    return name.replace('$','$$')

def verify_stage(stage, version, revision, *, minimum=6500):
    raw_stamp = stage_file(stage, STAMP).read_bytes()
    stamp = json.loads(raw_stamp)
    if (stamp.get('version'), stamp.get('product'), stamp.get('base'), stamp.get('installerSHA256'),
            stamp.get('sourceRevision')) != (version, PRODUCT, BASE_VERSION, BASE_HASH, revision):
        raise ValueError('Staged build was assembled from different release inputs; assemble a fresh stage')
    listing = (stage.parent / (stage.name + '.files')).read_bytes()
    if stamp.get('listingSHA256') != sha(listing):
        raise ValueError('Staged Windows runtime manifest changed after assembly')
    items = payload_files(listing, minimum=minimum)
    fingerprint, size = fingerprint_payload(stage, items)
    if stamp.get('payloadSHA256') != fingerprint:
        raise ValueError('Staged Windows runtime changed after assembly')
    return sorted([*items, STAMP]), size + len(raw_stamp), sha(raw_stamp)


def compile_setup(stage, compiler, out):
    repo = Path(__file__).resolve().parents[2]
    revision, source = read_source(repo, SETUP_INPUTS)
    version = json.loads(source['app/package.json'])['version']
    items, size, stamp_hash = verify_stage(stage, version, revision)
    folders = set()
    previous = None
    install, uninstall = [], []
    for name in sorted(items):
        path = PureWindowsPath(name)
        parent = path.parent
        if parent != previous:
            suffix = '\\'+literal(str(parent)) if parent.parts else ''
            install.append('SetOutPath "$INSTDIR'+suffix+'"')
            previous = parent
        folders.update(p for p in path.parents if p.parts)
        install.append('File "${PAYLOAD}\\'+literal(str(path))+'"')
        if name != f'{PRODUCT}.exe':
            uninstall.append('Delete "$INSTDIR\\'+literal(str(path))+'"')
    for folder in sorted(folders,key=lambda x:(-len(x.parts),str(x))):
        uninstall.append('RMDir "$INSTDIR\\'+literal(str(folder))+'"')
    out.mkdir(parents=True,exist_ok=True)
    target = out/f'DS-Bot-Enhanced-{version}-win-x64-Setup.exe'
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        temp = Path(tmp)
        temporary_target = temp / target.name
        script = temp / 'setup.nsi'
        icon = temp / 'icon.ico'
        script.write_bytes(source['scripts/windows/setup.nsi'])
        icon.write_bytes(source['app/assets/icon.ico'])
        for fname,rows in [('install',install),('uninstall',uninstall)]:
            (temp/(fname+'.nsh')).write_text('\n'.join(rows)+'\n','utf-8-sig')
        flags = dict(PAYLOAD=stage,VERSION=version,OUT=temporary_target,ICON=icon,
                     INSTALL_LIST=temp/'install.nsh',UNINSTALL_LIST=temp/'uninstall.nsh',SIZE_KB=size//1024)
        args = [str(compiler),'/INPUTCHARSET','UTF8','/V2',*[f'/D{k}={v}' for k,v in flags.items()],str(script)]
        subprocess.run(args,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0),timeout=360,check=True)
        if verify_stage(stage, version, revision) != (items, size, stamp_hash):
            raise ValueError('Stage changed during installer compilation')
        with temporary_target.open('rb') as f:
            digest = hashlib.file_digest(f,'sha256').hexdigest()
        checksum = temp / 'SHA256SUMS.txt'
        checksum.write_text(digest+'  '+target.name+'\n','ascii',newline='\n')
        os.replace(temporary_target, target)
        os.replace(checksum, out / checksum.name)
    print(target.name, target.stat().st_size, digest, len(items))

if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    for key in ['stage','compiler','out']:
        cli.add_argument('--'+key,type=Path,required=True)
    args = cli.parse_args()
    compile_setup(args.stage.resolve(),args.compiler.resolve(),args.out.resolve())
