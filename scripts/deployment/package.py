"""Build an explicit release archive and consistent local SQLite snapshot."""

import hashlib
import json
from pathlib import Path
import secrets
import sqlite3
import tarfile


ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / ".deployment"
RELEASE_ID = "20261124-" + secrets.token_hex(3)
EXCLUDED = {"node_modules", ".git", ".deployment", "__pycache__"}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    OUTPUT.mkdir(exist_ok=True)
    stage = OUTPUT / RELEASE_ID
    stage.mkdir()
    snapshot_path = stage / "app.db"
    with sqlite3.connect((ROOT / "data/app.db").as_uri() + "?mode=ro", uri=True) as source:
        statuses = dict(source.execute("SELECT status, COUNT(*) FROM reimbursement_task GROUP BY status"))
        if any(statuses.get(status, 0) for status in ("QUEUED", "EXECUTING")):
            raise RuntimeError("Pending financial execution must be reconciled before migration")
        with sqlite3.connect(snapshot_path) as target:
            source.backup(target)
            if target.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise RuntimeError("SQLite snapshot failed integrity check")
    release_path = OUTPUT / f"release-{RELEASE_ID}.tar.gz"
    with tarfile.open(release_path, "w:gz") as archive:
        for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ".env.example", "README.md"):
            archive.add(ROOT / name, arcname=name)
        for folder in ("apps", "packages", "scripts/deployment"):
            for path in sorted((ROOT / folder).rglob("*")):
                relative = path.relative_to(ROOT)
                if not path.is_file() or any(part in EXCLUDED for part in relative.parts):
                    continue
                if path.name.startswith(".env") or path.suffix in (".log", ".db", ".pyc"):
                    continue
                archive.add(path, arcname=relative.as_posix(), recursive=False)
    data_path = OUTPUT / f"data-{RELEASE_ID}.tar.gz"
    with tarfile.open(data_path, "w:gz") as archive:
        archive.add(snapshot_path, arcname="app.db")
        archive.add(ROOT / "data/files", arcname="files")
    for path in (release_path, data_path):
        with tarfile.open(path) as archive:
            for member in archive.getmembers():
                if member.name.startswith("/") or ".." in Path(member.name).parts or member.issym() or member.islnk():
                    raise RuntimeError("Unsafe archive entry")
    access_path = OUTPUT / "access.txt"
    if not access_path.exists():
        access_path.write_text(
            "系统：集团 AI 智能报销助手\n内网：http://192.0.2.10:8001/\n公网：http://203.0.113.10:5001/\n用户名：admin\n密码："
            + secrets.token_urlsafe(18) + "\n", encoding="utf-8"
        )
    manifest = {
        "release_id": RELEASE_ID,
        "stage_directory": f"/home/deploy/ai-reimbursement-deploy-{RELEASE_ID}",
        "release_file": str(release_path),
        "release_sha256": sha256(release_path),
        "data_file": str(data_path),
        "data_sha256": sha256(data_path),
        "task_status_counts": statuses,
    }
    (OUTPUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
