#!/usr/bin/env bash
set -euo pipefail

stage=${1:?staging directory required}
release_id=${2:?release id required}
case "$stage" in /home/deploy/ai-reimbursement-deploy-*) ;; *) echo 'Invalid staging path'; exit 1;; esac
[[ "$release_id" =~ ^20261124-[0-9a-f]{6}$ ]] || exit 1
base=/opt/ai-reimbursement
release="$base/releases/$release_id"
test ! -e "$release"
test -f "$stage/release.tar.gz"
test -f "$stage/data.tar.gz"
test -f "$stage/app.env"
test -f "$stage/access.txt"
test -x "$base/runtime/node/bin/node"
test -x "$base/runtime/ocr-venv/bin/python"
test ! -e /etc/nginx/conf.d/ai-reimbursement.conf

install -d -m 755 "$release" "$base/backups/$release_id"
chmod 700 "$base/backups/$release_id"
cp -a /etc/systemd/system/digital-capability-center.service "$base/backups/$release_id/"
cp -a /home/deploy/digital-capability-center/runtime.env "$base/backups/$release_id/digital-runtime.env"
systemctl cat digital-capability-center.service > "$base/backups/$release_id/digital-effective.service"
tar -xzf "$stage/release.tar.gz" -C "$release" --no-same-owner
test -f "$release/apps/api-server/dist/index.js"
test -f "$release/apps/web-console/dist/index.html"
test ! -e "$base/shared/data/app.db"
tar -xzf "$stage/data.tar.gz" -C "$base/shared/data" --no-same-owner
install -o root -g ai-reimbursement -m 640 "$stage/app.env" "$base/shared/.env"
ln -s "$base/shared/.env" "$release/.env"
ln -s "$release" "$base/current"
chown -R ai-reimbursement:ai-reimbursement "$base/shared/data"
chmod 750 "$base/shared/data"
chmod 600 "$base/shared/data/app.db"

export PATH="$base/runtime/node/bin:$PATH"
cd "$release"
pnpm --filter @ai-reimbursement/api-server... install --prod --frozen-lockfile

python3 - "$stage/access.txt" "$base/shared/.htpasswd" <<'PY'
from pathlib import Path
import crypt
import sys
content=Path(sys.argv[1]).read_text(encoding='utf-8')
password=next(line.split('：',1)[1] for line in content.splitlines() if line.startswith('密码：'))
hashed=crypt.crypt(password, crypt.mksalt(crypt.METHOD_SHA512))
Path(sys.argv[2]).write_text('admin:'+hashed+'\n',encoding='utf-8')
PY
chown root:www-data "$base/shared/.htpasswd"
chmod 640 "$base/shared/.htpasswd"
chmod 750 "$stage"

cat > /etc/systemd/system/ai-reimbursement-ocr.service <<'EOF'
[Unit]
Description=AI Reimbursement Local OCR
After=network.target

[Service]
Type=simple
User=ai-reimbursement
Group=ai-reimbursement
WorkingDirectory=/opt/ai-reimbursement/current
Environment=OCR_PORT=18002
Environment=OMP_NUM_THREADS=2
Environment=OPENBLAS_NUM_THREADS=2
Environment=XDG_CACHE_HOME=/opt/ai-reimbursement/shared/data/.cache
ExecStart=/opt/ai-reimbursement/runtime/ocr-venv/bin/python /opt/ai-reimbursement/current/scripts/deployment/ocr-server.py
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/ai-reimbursement/shared/data
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/ai-reimbursement-api.service <<'EOF'
[Unit]
Description=AI Reimbursement API
After=network-online.target ai-reimbursement-ocr.service
Wants=network-online.target ai-reimbursement-ocr.service

[Service]
Type=simple
User=ai-reimbursement
Group=ai-reimbursement
WorkingDirectory=/opt/ai-reimbursement/current
Environment=NODE_ENV=production
ExecStart=/opt/ai-reimbursement/runtime/node/bin/node /opt/ai-reimbursement/current/apps/api-server/dist/index.js
Restart=on-failure
RestartSec=3
TimeoutStopSec=90
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/ai-reimbursement/shared/data
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

cat > "$stage/ai-reimbursement.conf" <<'EOF'
server {
    listen 0.0.0.0:8001;
    server_name 192.0.2.10 203.0.113.10;
    root /opt/ai-reimbursement/current/apps/web-console/dist;
    index index.html;
    server_tokens off;
    client_max_body_size 220m;
    auth_basic "AI Reimbursement";
    auth_basic_user_file /opt/ai-reimbursement/shared/.htpasswd;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;

    location ^~ /api/public/temp-files/ {
        auth_basic off;
        limit_except GET { deny all; }
        proxy_pass http://127.0.0.1:18001;
        proxy_set_header Host $http_host;
        proxy_set_header Authorization "";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:18001;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Authorization "";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_request_buffering off;
        add_header Cache-Control no-store always;
    }

    location ~ /\. { deny all; }

    location / {
        try_files $uri $uri/ /index.html;
        add_header Cache-Control no-cache always;
    }
}
EOF

systemctl daemon-reload
systemctl enable --now ai-reimbursement-ocr.service ai-reimbursement-api.service
ready=0
for attempt in $(seq 1 45); do
    if curl -fsS http://127.0.0.1:18001/api/health >/dev/null && curl -fsS http://127.0.0.1:18002/health >/dev/null; then
        ready=1
        break
    fi
    sleep 1
done
test "$ready" = 1
printf 'NEW_SERVICES_READY\n'
