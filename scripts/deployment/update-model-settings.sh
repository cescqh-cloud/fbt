#!/usr/bin/env bash
set -euo pipefail

stage=${1:?staging directory required}
expected_sha=${2:?archive checksum required}
[[ "$stage" == /home/deploy/ai-reimbursement-model-settings-20261124 ]] || exit 1
[[ "$expected_sha" =~ ^[0-9a-f]{64}$ ]] || exit 1
base=/opt/ai-reimbursement
release=$(readlink -f "$base/current")
[[ "$release" == "$base"/releases/* ]] || exit 1
backup="$base/backups/model-settings-20261124"
test ! -e "$backup"
printf '%s  %s\n' "$expected_sha" "$stage/update.tar.gz" | sha256sum -c -

python3 - <<'PY'
import sqlite3
with sqlite3.connect('file:/opt/ai-reimbursement/shared/data/app.db?mode=ro',uri=True) as db:
    assert db.execute("SELECT COUNT(*) FROM reimbursement_task WHERE status IN ('QUEUED','EXECUTING')").fetchone()[0]==0, 'Financial tasks are executing'
PY

install -d -m 700 "$backup"
cp -a "$base/shared/.env" "$backup/environment-before"
cp -a /etc/nginx/conf.d/ai-reimbursement.conf "$backup/nginx-before.conf"
tar -czf "$backup/code-before.tar.gz" -C "$release" \
    apps/api-server/src apps/api-server/dist apps/web-console/src apps/web-console/dist \
    packages/reimbursement-core/src packages/reimbursement-core/dist \
    packages/invoice-engine/src packages/invoice-engine/dist \
    packages/expense-classifier/src packages/expense-classifier/dist \
    packages/agent-core/src packages/agent-core/dist

rollback() {
    status=$?
    trap - ERR
    systemctl stop ai-reimbursement-api.service || true
    tar -xzf "$backup/code-before.tar.gz" -C "$release" --no-same-owner
    cp -a "$backup/environment-before" "$base/shared/.env"
    cp -a "$backup/nginx-before.conf" /etc/nginx/conf.d/ai-reimbursement.conf
    nginx -t && systemctl reload nginx
    systemctl start ai-reimbursement-api.service
    echo 'MODEL_SETTINGS_UPDATE_FAILED_ROLLED_BACK'
    exit "$status"
}
trap rollback ERR

systemctl stop ai-reimbursement-api.service
tar -xzf "$stage/update.tar.gz" -C "$release" --no-same-owner

python3 - <<'PY'
from pathlib import Path
env=Path('/opt/ai-reimbursement/shared/.env')
lines=env.read_text().splitlines()
lines=[x for x in lines if not x.startswith('MODEL_SETTINGS_ADMIN_REQUIRED=')]
lines.append('MODEL_SETTINGS_ADMIN_REQUIRED=true')
env.write_text('\n'.join(lines)+'\n')
nginx=Path('/etc/nginx/conf.d/ai-reimbursement.conf')
content=nginx.read_text()
header='proxy_set_header X-Settings-Admin $remote_user;'
if header not in content:
    marker='    location /api/ {\n'
    assert content.count(marker)==1, 'Unknown API proxy configuration'
    content=content.replace(marker,marker+'        '+header+'\n',1)
nginx.write_text(content)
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
python3 - <<'PY'
import json,urllib.error,urllib.request
base='http://127.0.0.1:18001'
try:
    urllib.request.urlopen(base+'/api/settings/llm',timeout=10)
    raise RuntimeError('Model settings admin guard missing')
except urllib.error.HTTPError as error:
    assert error.code==403
request=urllib.request.Request(base+'/api/settings/llm',headers={'X-Settings-Admin':'admin'})
settings=json.load(urllib.request.urlopen(request,timeout=15))
assert settings['ready'] and settings['model']=='cn:hy4flash-free'
assert 'apiKey' not in settings
assert settings['source']=='environment', 'Existing configuration must remain active'
print('MODEL_SETTINGS_READY admin-only previous-model-preserved secret-not-returned')
PY
trap - ERR
systemctl is-active ai-reimbursement-api ai-reimbursement-ocr ai-reimbursement-model-proxy nginx
echo 'MODEL_SETTINGS_UPDATE_OK'
