"""Package the existing, application-selected model proxy for the target host."""

import hashlib
from io import BytesIO
import json
from pathlib import Path
import tarfile
import urllib.request
import zipfile


ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / ".deployment"
SOURCE = Path("C:/wb2api")


def main():
    release = json.loads((OUTPUT / "model-proxy-release.json").read_text())
    asset = release["assets"][0]
    archive_path = OUTPUT / asset["name"]
    if not archive_path.exists():
        urllib.request.urlretrieve(asset["url"], archive_path)
    digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    if "sha256:" + digest != asset["digest"]:
        raise RuntimeError("Model proxy release checksum mismatch")
    with zipfile.ZipFile(archive_path) as archive:
        candidates = [name for name in archive.namelist() if Path(name).name == "wb2api"]
        if len(candidates) != 1:
            raise RuntimeError("Unexpected model proxy release layout")
        binary = archive.read(candidates[0])
    if not binary.startswith(b"\x7fELF"):
        raise RuntimeError("Expected Linux executable")
    config = json.loads((SOURCE / "config.json").read_text(encoding="utf-8-sig"))
    values = {}
    for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            values[key] = value.strip().strip('"').strip("'")
    config["listen"] = "127.0.0.1:7863"
    config["api_key"] = values["LLM_API_KEY"]
    config["auth_dir"] = "/opt/ai-reimbursement/shared/model-proxy/auths"
    config["state_file"] = "/opt/ai-reimbursement/shared/model-proxy/data/state.json"
    for key, value in config.get("schedule", {}).items():
        if isinstance(value, bool):
            config["schedule"][key] = key == "keepalive_enabled"
        elif key.endswith("_hours") and key != "keepalive_hours":
            config["schedule"][key] = []
    for key, value in config.get("update", {}).items():
        if isinstance(value, bool):
            config["update"][key] = False
    config.setdefault("alerting", {})["enabled"] = False
    config["alerting"]["webhook_url"] = ""
    config["alerting"]["secret"] = ""
    config.setdefault("watchdog", {})["enabled"] = False
    config["upstash"] = {"url": "", "token": ""}
    logging = config.setdefault("logging", {})
    logging["request_archive_enabled"] = False
    logging["request_client_info"] = False
    target = OUTPUT / "model-proxy.tar.gz"
    with tarfile.open(target, "w:gz") as archive:
        for name, content, mode in (
            ("wb2api", binary, 0o755),
            ("config.json", json.dumps(config, ensure_ascii=False, indent=2).encode(), 0o600),
        ):
            info = tarfile.TarInfo(name)
            info.mode = mode
            info.size = len(content)
            archive.addfile(info, BytesIO(content))
        auth_files = sorted((SOURCE / "auths").glob("*.json"))
        if len(auth_files) != 1:
            raise RuntimeError("Inspect selected model accounts before migration")
        for path in auth_files:
            archive.add(path, arcname="auths/" + path.name)
    print("Model proxy release verified:", release["tag"])
    print("Private deployment bundle SHA-256:", hashlib.sha256(target.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
