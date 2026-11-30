#!/usr/bin/env bash
set -euo pipefail

stage=${1:?staging directory required}
release_id=${2:?release id required}
case "$stage" in /home/deploy/ai-reimbursement-deploy-*) ;; *) exit 1;; esac
[[ "$release_id" =~ ^20261124-[0-9a-f]{6}$ ]] || exit 1
base=/opt/ai-reimbursement
dropin=/etc/systemd/system/digital-capability-center.service.d/90-port-8002.conf
test -f "$stage/ai-reimbursement.conf"
test ! -e "$dropin"
test ! -e /etc/nginx/conf.d/ai-reimbursement.conf
if ss -ltn | awk '{print $4}' | grep -Eq ':8002$'; then echo 'Port 8002 is occupied'; exit 1; fi
curl -fsS http://127.0.0.1:18001/api/health >/dev/null
curl -fsS http://127.0.0.1:18002/health >/dev/null

rollback() {
    status=$?
    trap - ERR
    echo 'CUTOVER_FAILED_RESTORING_OLD_PORT'
    if test -f /etc/nginx/conf.d/ai-reimbursement.conf; then
        mv /etc/nginx/conf.d/ai-reimbursement.conf "$base/backups/$release_id/failed-nginx.conf"
        nginx -t && systemctl reload nginx
    fi
    if test -f "$dropin"; then
        mv "$dropin" "$base/backups/$release_id/failed-port-8002.conf"
    fi
    cp -a "$base/backups/$release_id/digital-runtime.env" /home/deploy/digital-capability-center/runtime.env
    systemctl daemon-reload
    systemctl restart digital-capability-center.service
    exit "$status"
}
trap rollback ERR

install -d -m 755 "$(dirname "$dropin")"
cat > "$dropin" <<'EOF'
[Service]
ExecStart=
ExecStart=/home/deploy/digital-capability-center/venv/bin/uvicorn app.main:app --app-dir /home/deploy/digital-capability-center/backend --host 0.0.0.0 --port 8002 --workers 1 --no-access-log
EOF

python3 - <<'PY'
from pathlib import Path
path=Path('/home/deploy/digital-capability-center/runtime.env')
lines=path.read_text().splitlines()
for index,line in enumerate(lines):
    if line.startswith('APP_URL='):
        lines[index]='APP_URL=http://192.0.2.10:8002'
path.write_text('\n'.join(lines)+'\n')
PY
systemctl daemon-reload
systemctl restart digital-capability-center.service
old_ready=0
for attempt in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:8002/ | grep -q '数字能力中心'; then old_ready=1; break; fi
    sleep 1
done
test "$old_ready" = 1

install -o root -g root -m 644 "$stage/ai-reimbursement.conf" /etc/nginx/conf.d/ai-reimbursement.conf
nginx -t
systemctl reload nginx

python3 - "$stage/access.txt" <<'PY'
import base64
from pathlib import Path
import sys
import urllib.error
import urllib.request
password=next(x.split('：',1)[1] for x in Path(sys.argv[1]).read_text().splitlines() if x.startswith('密码：'))
base='http://127.0.0.1:8001'
for path in ('/', '/api/health', '/api/metadata/employees'):
    try:
        urllib.request.urlopen(base+path,timeout=15)
        raise RuntimeError('Unauthenticated endpoint was exposed: '+path)
    except urllib.error.HTTPError as error:
        assert error.code == 401, error.code
headers={'Authorization':'Basic '+base64.b64encode(('admin:'+password).encode()).decode()}
request=urllib.request.Request(base+'/',headers=headers)
assert '集团 AI 智能报销助手' in urllib.request.urlopen(request,timeout=15).read().decode()
request=urllib.request.Request(base+'/api/health',headers=headers)
assert urllib.request.urlopen(request,timeout=30).status == 200
print('AUTH_AND_APPLICATION_VERIFIED')
PY
trap - ERR
printf 'CUTOVER_OK old=8002 new=8001\n'
