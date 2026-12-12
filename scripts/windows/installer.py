"""Compile per-user NSIS setup from the pinned archive member list."""
from pathlib import Path, PureWindowsPath
import argparse, hashlib, json, subprocess, tempfile, os

def literal(name):
    if '"' in name or '\n' in name or '\r' in name:
        raise ValueError(name)
    return name.replace('$','$$')

def compile_setup(stage, compiler, out):
    repo = Path(__file__).resolve().parents[2]
    version = json.loads((repo/'app/package.json').read_bytes())['version']
    stamp = json.loads((stage/'Enhanced.json').read_bytes())
    if version != stamp['version'] or stamp['product'] != 'DS Bot Enhanced':
        raise ValueError('Staged build is out of date')
    items = set()
    for record in (stage.parent/(stage.name+'.files')).read_text('utf8').split('\n\n'):
        attrs = dict(kv.split(' = ',1) for kv in record.splitlines() if ' = ' in kv)
        if 'Path' not in attrs or attrs['Attributes'].startswith('D'):
            continue
        name = PureWindowsPath(attrs['Path'])
        if name.anchor or '..' in name.parts:
            raise ValueError(str(name))
        items.add(str(name))
    items.remove('DS Bot.exe')
    items.update(['DS Bot Enhanced.exe','LICENSE.txt','NOTICE.txt','MODIFICATIONS.md','Enhanced.json'])
    if len(items) < 6500:
        raise ValueError('Incomplete Windows runtime manifest')
    size = 0
    folders = set()
    previous = None
    install, uninstall = [], []
    for name in sorted(items):
        file = stage/name
        if not file.is_file() or file.is_symlink() or not file.resolve().is_relative_to(stage):
            raise ValueError(name)
        size += file.stat().st_size
        parent = PureWindowsPath(name).parent
        if parent != previous:
            suffix = '\\'+literal(str(parent)) if parent.parts else ''
            install.append('SetOutPath "$INSTDIR'+suffix+'"')
            previous = parent
        folders.update(p for p in PureWindowsPath(name).parents if p.parts)
        install.append('File "${PAYLOAD}\\'+literal(name)+'"')
        if name != 'DS Bot Enhanced.exe':
            uninstall.append('Delete "$INSTDIR\\'+literal(name)+'"')
    for folder in sorted(folders,key=lambda x:(-len(x.parts),str(x))):
        uninstall.append('RMDir "$INSTDIR\\'+literal(str(folder))+'"')
    out.mkdir(parents=True,exist_ok=True)
    target = out/f'DS-Bot-Enhanced-{version}-win-x64-Setup.exe'
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        temp = Path(tmp)
        for fname,rows in [('install',install),('uninstall',uninstall)]:
            (temp/(fname+'.nsh')).write_text('\n'.join(rows)+'\n','utf-8-sig')
        flags = dict(PAYLOAD=stage,VERSION=version,OUT=target,ICON=repo/'app/assets/icon.ico',
                     INSTALL_LIST=temp/'install.nsh',UNINSTALL_LIST=temp/'uninstall.nsh',SIZE_KB=size//1024)
        script=Path(__file__).with_name('setup.nsi')
        args = [str(compiler),'/INPUTCHARSET','UTF8','/V2',*[f'/D{k}={v}' for k,v in flags.items()],str(script)]
        subprocess.run(args,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0),timeout=360,check=True)
    with target.open('rb') as f:
        digest = hashlib.file_digest(f,'sha256').hexdigest()
    (out/'SHA256SUMS.txt').write_text(digest+'  '+target.name+'\n','ascii',newline='\n')
    print(target.name, target.stat().st_size, digest, len(items))

if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    for key in ['stage','compiler','out']:
        cli.add_argument('--'+key,type=Path,required=True)
    args = cli.parse_args()
    compile_setup(args.stage.resolve(),args.compiler.resolve(),args.out.resolve())
