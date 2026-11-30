#!/usr/bin/env bash
set -euo pipefail

phase=${1:?phase required}
release_id=${2:?release id required}
expected_sha=${3:?archive checksum required}
[[ "$release_id" =~ ^20261125-pool-[0-9a-f]{6}$ ]] || exit 1
[[ "$expected_sha" =~ ^[0-9a-f]{64}$ ]] || exit 1
base=/opt/ai-reimbursement
stage="/home/deploy/ai-reimbursement-$release_id"
release="$base/releases/$release_id"
backup="$base/backups/$release_id"
export PATH="$base/runtime/node/bin:$PATH"

if [[ "$phase" == prepare ]]; then
  test ! -e "$release"
  test ! -e "$backup"
  old=$(readlink -f "$base/current")
  [[ "$old" == "$base"/releases/* ]] || exit 1
  printf '%s  %s\n' "$expected_sha" "$stage/release.tar.gz" | sha256sum -c -
  python3 - "$stage/release.tar.gz" <<'PY'
import sys, tarfile
from pathlib import PurePosixPath
with tarfile.open(sys.argv[1]) as archive:
    for item in archive:
        p=PurePosixPath(item.name)
        assert not p.is_absolute() and '..' not in p.parts and not item.issym() and not item.islnk()
        assert item.isfile() or item.isdir()
PY
  install -d -m 755 "$release"
  install -d -m 700 "$backup"
  printf '%s\n' "$old" > "$backup/previous-release"
  cp -a "$base/shared/.env" "$backup/environment-before"
  cp -a /etc/nginx/conf.d/ai-reimbursement.conf "$backup/nginx-before.conf"
  tar -xzf "$stage/release.tar.gz" -C "$release" --no-same-owner
  test -f "$release/apps/api-server/dist/invoice-pool/routes.js"
  test -f "$release/apps/web-console/dist/index.html"
  ln -s "$base/shared/.env" "$release/.env"
  ln -s "$base/shared/data" "$release/data"
  # Preserve assets still referenced by already open browser tabs.
  cp -an "$old/apps/web-console/dist/assets/." "$release/apps/web-console/dist/assets/"
  cd "$release"
  pnpm --filter @ai-reimbursement/api-server... install --prod --frozen-lockfile --ignore-scripts
  node --check apps/api-server/dist/invoice-pool/service.js
  node --check apps/api-server/dist/invoice-pool/mailbox.js
  node --check apps/api-server/dist/app.js
  echo INVOICE_POOL_PREPARED
  exit 0
fi

[[ "$phase" == activate ]] || exit 1
test -d "$release/apps/api-server/node_modules/imapflow"
old=$(cat "$backup/previous-release")
[[ "$old" == "$base"/releases/* ]] || exit 1
[[ "$(readlink -f "$base/current")" == "$old" ]] || { echo 'Current release changed'; exit 1; }
python3 - <<'PY'
import sqlite3
with sqlite3.connect('file:/opt/ai-reimbursement/shared/data/app.db?mode=ro',uri=True) as db:
    assert db.execute("SELECT COUNT(*) FROM reimbursement_task WHERE status IN ('QUEUED','EXECUTING')").fetchone()[0]==0,'Financial execution in progress'
PY

rollback() {
  status=$?
  trap - ERR
  systemctl stop ai-reimbursement-api.service || true
  cp -a "$backup/environment-before" "$base/shared/.env"
  cp -a "$backup/nginx-before.conf" /etc/nginx/conf.d/ai-reimbursement.conf
  ln -s "$old" "$base/current-pool-rollback"
  mv -Tf "$base/current-pool-rollback" "$base/current"
  nginx -t && systemctl reload nginx
  systemctl start ai-reimbursement-api.service
  echo INVOICE_POOL_FAILED_ROLLED_BACK
  exit "$status"
}
trap rollback ERR
systemctl stop ai-reimbursement-api.service
python3 - "$backup" <<'PY'
import json, os, pathlib, sqlite3, sys, tempfile
backup=pathlib.Path(sys.argv[1])
path='/opt/ai-reimbursement/shared/data/app.db'
with sqlite3.connect(path) as db, sqlite3.connect(backup/'app-before.db') as target:
    db.backup(target)
    assert target.execute('PRAGMA quick_check').fetchone()[0]=='ok'
    counts={table:db.execute('SELECT COUNT(*) FROM '+table).fetchone()[0] for table in ['reimbursement_task','invoice_file','invoice_record','employee_mapping']}
    (backup/'counts-before.json').write_text(json.dumps(counts))
env=pathlib.Path('/opt/ai-reimbursement/shared/.env')
stat=env.stat()
lines=[line for line in env.read_text().splitlines() if not line.startswith('MAILBOX_ALLOW_HTTP_BINDING=')]
lines.append('MAILBOX_ALLOW_HTTP_BINDING=true')
fd,tmp=tempfile.mkstemp(dir=env.parent,prefix='.mailbox-env-')
with os.fdopen(fd,'w') as stream:stream.write('\n'.join(lines)+'\n')
os.chmod(tmp,stat.st_mode & 0o777)
os.chown(tmp,stat.st_uid,stat.st_gid)
os.replace(tmp,env)
PY
ln -s "$release" "$base/current-pool-next"
mv -Tf "$base/current-pool-next" "$base/current"
python3 - <<'PY'
from pathlib import Path
p=Path('/etc/nginx/conf.d/ai-reimbursement.conf')
lines=p.read_text().splitlines()
for i,line in enumerate(lines):
    if line.strip().startswith('root ') and '/opt/ai-reimbursement/' in line:
        lines[i]='    root /opt/ai-reimbursement/current/apps/web-console/dist;'
p.write_text('\n'.join(lines)+'\n')
PY
nginx -t
systemctl reload nginx
systemctl start ai-reimbursement-api.service
ready=0
for attempt in $(seq 1 35); do
  if curl -fsS http://127.0.0.1:18001/api/health >/dev/null; then ready=1; break; fi
  sleep 1
done
test "$ready" = 1
python3 - "$backup" <<'PY'
import json,pathlib,sqlite3,sys,urllib.request,urllib.error
backup=pathlib.Path(sys.argv[1])
before=json.loads((backup/'counts-before.json').read_text())
with sqlite3.connect('file:/opt/ai-reimbursement/shared/data/app.db?mode=ro',uri=True) as db:
    assert db.execute('PRAGMA quick_check').fetchone()[0]=='ok'
    after={table:db.execute('SELECT COUNT(*) FROM '+table).fetchone()[0] for table in before}
    assert before==after,(before,after)
    assert db.execute("SELECT COUNT(*) FROM schema_migrations WHERE id='002_personal_invoice_pool'").fetchone()[0]==1
    assert db.execute('SELECT COUNT(*) FROM personal_mailbox').fetchone()[0]==0
    print('DATA_PRESERVED',json.dumps(after))
for path in ['/api/invoice-pool','/api/mailbox']:
    try:
        urllib.request.urlopen('http://127.0.0.1:18001'+path,timeout=10)
        raise AssertionError('Personal identity guard missing')
    except urllib.error.HTTPError as error:assert error.code==401
print('PERSONAL_AUTH_GUARDS_OK')
PY
cd "$release"
sudo -u ai-reimbursement "$base/runtime/node/bin/node" --input-type=module -e "import {loadConfigFromEnv} from './apps/api-server/dist/config.js';const c=loadConfigFromEnv();if(!c.mailboxAllowHttpBinding)process.exit(1);console.log('HTTP_SELF_SERVICE_ENABLED', c.appEnv);"
trap - ERR
systemctl is-active ai-reimbursement-api ai-reimbursement-ocr ai-reimbursement-model-proxy nginx
echo INVOICE_POOL_UPDATE_OK
