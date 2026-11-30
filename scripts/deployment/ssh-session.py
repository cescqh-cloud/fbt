"""Small stdin-controlled SSH deployment session; credentials stay in memory."""

import json
import getpass
import os
from pathlib import Path
import sys
import time

import paramiko


sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")
LOG_PATH = Path(sys.argv[3]) if len(sys.argv) > 3 else None
if LOG_PATH:
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)


def emit(value):
    record = json.dumps(value, ensure_ascii=False)
    if LOG_PATH:
        with LOG_PATH.open("a", encoding="utf-8") as log:
            log.write(record + "\n")
        if "stream" in value:
            return
    print(record, flush=True)


def requests():
    if len(sys.argv) < 5:
        yield from sys.stdin
        return
    queue = Path(sys.argv[4])
    consumed = 0
    while True:
        if queue.exists():
            lines = queue.read_text(encoding="utf-8-sig").splitlines()
            for line in lines[consumed:]:
                consumed += 1
                if line.strip():
                    yield line
        time.sleep(0.25)


def main():
    host, user = sys.argv[1:3]
    emit({"event": "credentials_required", "host": host, "user": user})
    password = getpass.getpass("SSH password: ")
    if os.name == "nt":
        import ctypes
        import msvcrt
        handle = msvcrt.get_osfhandle(sys.stdin.fileno())
        mode = ctypes.c_uint32()
        kernel = ctypes.windll.kernel32
        if kernel.GetConsoleMode(ctypes.c_void_p(handle), ctypes.byref(mode)):
            kernel.SetConsoleMode(ctypes.c_void_p(handle), mode.value & ~0x0004)
    client = paramiko.SSHClient()
    client.load_system_host_keys(os.path.expanduser("~/.ssh/known_hosts"))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    client.connect(
        host,
        username=user,
        password=password,
        look_for_keys=False,
        allow_agent=False,
        timeout=12,
        auth_timeout=12,
    )
    client.get_transport().set_keepalive(30)
    emit({"event": "connected", "host": host, "user": user})
    try:
        for line in requests():
            if not line.strip():
                continue
            request = json.loads(line)
            request_id = request.get("id")
            try:
                operation = request["op"]
                if operation == "close":
                    break
                if operation in {"put", "get", "put_env"}:
                    with client.open_sftp() as sftp:
                        if operation == "put":
                            sftp.put(request["local"], request["remote"])
                            sftp.chmod(request["remote"], request.get("mode", 0o600))
                        elif operation == "get":
                            sftp.get(request["remote"], request["local"])
                        else:
                            values = {}
                            for entry in Path(request["local"]).read_text(encoding="utf-8-sig").splitlines():
                                if not entry.strip() or entry.lstrip().startswith("#") or "=" not in entry:
                                    continue
                                key, value = entry.split("=", 1)
                                values[key.strip()] = value.strip()
                            values.update(request.get("overrides", {}))
                            content = "\n".join(f"{key}={value}" for key, value in values.items()) + "\n"
                            with sftp.open(request["remote"], "w") as remote_file:
                                remote_file.write(content.encode("utf-8"))
                            sftp.chmod(request["remote"], 0o600)
                    emit({"id": request_id, "event": "transferred", "remote": request["remote"]})
                    continue
                if operation != "run":
                    raise ValueError("Unsupported operation")
                command = "sudo -S -p '' bash -s" if request.get("sudo") else "bash -s"
                stdin, stdout, stderr = client.exec_command(command, timeout=15)
                if request.get("sudo"):
                    stdin.write(password + "\n")
                stdin.write(request["script"] + "\n")
                stdin.flush()
                stdin.channel.shutdown_write()
                channel = stdout.channel
                deadline = time.monotonic() + request.get("timeout", 180)
                while True:
                    for is_stderr in (False, True):
                        ready = channel.recv_stderr_ready if is_stderr else channel.recv_ready
                        receive = channel.recv_stderr if is_stderr else channel.recv
                        while ready():
                            data = receive(65536).decode("utf-8", "replace").replace(password, "[REDACTED]")
                            emit({"id": request_id, "stream": "stderr" if is_stderr else "stdout", "text": data})
                    if channel.exit_status_ready() and not channel.recv_ready() and not channel.recv_stderr_ready():
                        break
                    if time.monotonic() > deadline:
                        channel.close()
                        raise TimeoutError("Remote command exceeded timeout")
                    time.sleep(0.05)
                emit({"id": request_id, "event": "complete", "exit_code": channel.recv_exit_status()})
            except Exception as exc:
                emit({"id": request_id, "event": "error", "error": str(exc).replace(password, "[REDACTED]")})
    finally:
        client.close()


if __name__ == "__main__":
    main()
