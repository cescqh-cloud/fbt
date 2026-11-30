"""Package code only; personal credentials, databases and attachments are never copied."""
import hashlib
import json
import secrets
import tarfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[2]
OUT=ROOT/'.deployment'
release_id='20261125-pool-'+secrets.token_hex(3)
archive=OUT/(release_id+'.tar.gz')
excluded={'node_modules','.git','.deployment','__pycache__'}
with tarfile.open(archive,'w:gz') as target:
    for name in ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','tsconfig.base.json','README.md']:
        target.add(ROOT/name,arcname=name,recursive=False)
    for folder in ['apps','packages','scripts/deployment']:
        for p in sorted((ROOT/folder).rglob('*')):
            relative=p.relative_to(ROOT)
            if not p.is_file() or p.is_symlink() or any(part in excluded for part in relative.parts):continue
            if p.name.startswith('.env') or p.suffix in {'.log','.db','.sqlite','.pyc'}:continue
            target.add(p,arcname=relative.as_posix(),recursive=False)
    target.add(ROOT/'docs/personal-invoice-pool.md',arcname='docs/personal-invoice-pool.md',recursive=False)
manifest={'release_id':release_id,'archive':str(archive),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),
          'stage':'/home/deploy/ai-reimbursement-'+release_id,'bytes':archive.stat().st_size}
(OUT/'invoice-pool-manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf-8')
print(json.dumps(manifest,ensure_ascii=False))
