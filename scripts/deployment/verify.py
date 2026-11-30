"""Read-only deployment checks; credentials and employee details are not printed."""

import base64
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parents[2]
password = next(
    line.split("：", 1)[1]
    for line in (ROOT / ".deployment/access.txt").read_text(encoding="utf-8").splitlines()
    if line.startswith("密码：")
)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
authorization = "Basic " + base64.b64encode(("admin:" + password).encode()).decode()
report = []


def request(base, path, authenticate=True, method="GET", body=None):
    headers = {"Authorization": authorization} if authenticate else {}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=body, headers=headers, method=method)
    try:
        response = opener.open(req, timeout=90)
        return response.status, response.read(), response.headers
    except urllib.error.HTTPError as error:
        return error.code, error.read(), error.headers


for base in ("http://192.0.2.10:8001", "http://203.0.113.10:5001"):
    entry = {"url": base}
    for path in ("/", "/api/health", "/api/metadata/employees", "/api/tasks"):
        code, _, _ = request(base, path, False)
        assert code == 401, (base, path, "unauthenticated", code)
    code, html, _ = request(base, "/")
    assert code == 200 and "集团 AI 智能报销助手" in html.decode(), (base, code)
    entry["page"] = "ok"
    code, body, _ = request(base, "/api/settings")
    assert code == 200, (base, "settings", code)
    settings = json.loads(body)
    entry["environment"] = settings["environment"]
    entry["production_writes_enabled"] = settings["enableProductionWrites"]
    entry["ocr_provider"] = settings["providers"]["ocr"]["provider"]
    entry["agent_ready"] = settings["agentRuntime"]["llmReady"]
    code, body, _ = request(base, "/api/metadata/employees")
    assert code == 200
    entry["employee_count"] = len(json.loads(body)["employees"])
    code, body, _ = request(base, "/api/tasks")
    assert code == 200
    entry["visible_task_count"] = len(json.loads(body)["tasks"])
    code, _, _ = request(base, "/api/public/temp-files/invalid-deployment-test-token", False)
    assert code in (400, 404), (base, "invalid public token", code)
    entry["access_protection"] = "ok"
    report.append(entry)

response = opener.open("http://192.0.2.10:8002/", timeout=15)
assert response.status == 200 and "数字能力中心" in response.read().decode()
report.append({"url": "http://192.0.2.10:8002", "old_system": "ok"})

if "--model" in sys.argv:
    code, body, _ = request("http://192.0.2.10:8001", "/api/agent/test-connection", method="POST", body=b"{}")
    assert code == 200
    result = json.loads(body)
    assert result["ok"], "Agent model connection failed"
    report.append({"model_connection": "ok", "duration_ms": result["durationMs"]})

output = ROOT / ".deployment/verification.json"
output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(report, ensure_ascii=False, indent=2))
