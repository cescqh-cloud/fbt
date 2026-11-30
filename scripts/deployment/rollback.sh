#!/usr/bin/env bash
set -euo pipefail

release_id=${1:?release id required}
[[ "$release_id" =~ ^20261124-[0-9a-f]{6}$ ]] || exit 1
base=/opt/ai-reimbursement
backup="$base/backups/$release_id"
test -f "$backup/digital-runtime.env"
test -f "$backup/digital-capability-center.service"
stamp=$(date -u +%Y%m%dT%H%M%SZ)

systemctl disable --now ai-reimbursement-api.service ai-reimbursement-ocr.service ai-reimbursement-model-proxy.service
if test -f /etc/nginx/conf.d/ai-reimbursement.conf; then
    mv /etc/nginx/conf.d/ai-reimbursement.conf "$backup/nginx-disabled-$stamp.conf"
    nginx -t
    systemctl reload nginx
fi
dropin=/etc/systemd/system/digital-capability-center.service.d/90-port-8002.conf
if test -f "$dropin"; then
    mv "$dropin" "$backup/port-8002-disabled-$stamp.conf"
fi
cp -a "$backup/digital-runtime.env" /home/deploy/digital-capability-center/runtime.env
systemctl daemon-reload
systemctl restart digital-capability-center.service
echo 'Old system restored to port 8001; new application data retained.'
