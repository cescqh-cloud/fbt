#!/usr/bin/env bash
set -euo pipefail

stage=${1:?staging directory required}
case "$stage" in /home/deploy/ai-reimbursement-deploy-*) ;; *) exit 1;; esac
base=/opt/ai-reimbursement
proxy_data="$base/shared/model-proxy"
test ! -e "$proxy_data"
test -f "$stage/model-proxy.tar.gz"
if ss -ltn | awk '{print $4}' | grep -Eq ':7863$'; then echo 'Model proxy port already occupied'; exit 1; fi

install -d -o ai-reimbursement -g ai-reimbursement -m 750 "$proxy_data" "$proxy_data/data"
install -d -o root -g root -m 755 "$base/runtime/model-proxy"
tar -xzf "$stage/model-proxy.tar.gz" -C "$proxy_data" --no-same-owner
mv "$proxy_data/wb2api" "$base/runtime/model-proxy/wb2api"
chown root:root "$base/runtime/model-proxy/wb2api"
chmod 755 "$base/runtime/model-proxy/wb2api"
chown -R ai-reimbursement:ai-reimbursement "$proxy_data"
find "$proxy_data" -type d -exec chmod 750 {} +
find "$proxy_data" -type f -exec chmod 600 {} +

cat > /etc/systemd/system/ai-reimbursement-model-proxy.service <<'EOF'
[Unit]
Description=AI Reimbursement Private Model Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ai-reimbursement
Group=ai-reimbursement
WorkingDirectory=/opt/ai-reimbursement/shared/model-proxy
Environment=TZ=Asia/Hong_Kong
ExecStart=/opt/ai-reimbursement/runtime/model-proxy/wb2api -config /opt/ai-reimbursement/shared/model-proxy/config.json
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/ai-reimbursement/shared/model-proxy
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
install -d -m 755 /etc/systemd/system/ai-reimbursement-api.service.d
cat > /etc/systemd/system/ai-reimbursement-api.service.d/90-model-proxy.conf <<'EOF'
[Unit]
After=ai-reimbursement-model-proxy.service
Wants=ai-reimbursement-model-proxy.service
EOF
systemctl daemon-reload
systemctl enable --now ai-reimbursement-model-proxy.service
for attempt in $(seq 1 20); do
    if ss -ltn | awk '{print $4}' | grep -Eq '^127\.0\.0\.1:7863$'; then
        echo 'MODEL_PROXY_READY loopback-only'
        exit 0
    fi
    sleep 1
done
exit 1
