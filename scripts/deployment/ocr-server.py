"""Local-only RapidOCR endpoint consumed by OCR_PROVIDER=local_http."""

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import queue

import cv2
import numpy as np
from rapidocr_onnxruntime import RapidOCR


MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_REQUEST_BYTES = (MAX_IMAGE_BYTES * 4 // 3) + 4096
# 仅在内存推理前对超大手机拍摄原图限长边（不修改任何磁盘原件），显著缩短图片 OCR 耗时
MAX_OCR_LONG_EDGE = int(os.environ.get("OCR_MAX_LONG_EDGE", "2200"))
OCR_WORKERS = max(1, min(4, int(os.environ.get("OCR_WORKERS", "2"))))
OCR_INTRA_THREADS = max(1, min(8, int(os.environ.get("OCR_INTRA_THREADS", "4"))))

ENGINE_POOL = queue.Queue()
for _ in range(OCR_WORKERS):
    ENGINE_POOL.put(
        RapidOCR(
            intra_op_num_threads=OCR_INTRA_THREADS,
            inter_op_num_threads=1,
        )
    )


def downscale_for_ocr(image):
    h, w = image.shape[:2]
    long_edge = max(h, w)
    if long_edge <= MAX_OCR_LONG_EDGE:
        return image
    scale = MAX_OCR_LONG_EDGE / float(long_edge)
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))
    return cv2.resize(image, (new_w, new_h), interpolation=cv2.INTER_AREA)


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalOCR"

    def respond(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            return self.respond(404, {"error": "NOT_FOUND"})
        self.respond(200, {"ok": True, "provider": "rapidocr_onnxruntime"})

    def do_POST(self):
        if self.path != "/ocr":
            return self.respond(404, {"error": "NOT_FOUND"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_REQUEST_BYTES:
                return self.respond(413, {"error": "INVALID_REQUEST_SIZE"})
            payload = json.loads(self.rfile.read(length))
            if payload.get("mimeType") not in ("image/png", "image/jpeg"):
                return self.respond(415, {"error": "UNSUPPORTED_IMAGE_TYPE"})
            raw = base64.b64decode(payload["contentBase64"], validate=True)
            if len(raw) > MAX_IMAGE_BYTES:
                return self.respond(413, {"error": "IMAGE_TOO_LARGE"})
            image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
            if image is None or image.shape[0] * image.shape[1] > 40_000_000:
                return self.respond(400, {"error": "INVALID_IMAGE"})
            ocr_image = downscale_for_ocr(image)
            engine = ENGINE_POOL.get()
            try:
                result, _ = engine(ocr_image)
            finally:
                ENGINE_POOL.put(engine)
            lines = [str(row[1]) for row in (result or [])]
            self.respond(200, {"text": "\n".join(lines), "lines": lines})
        except (KeyError, ValueError, TypeError):
            self.respond(400, {"error": "INVALID_OCR_REQUEST"})
        except Exception:
            self.respond(500, {"error": "OCR_FAILED"})

    def log_message(self, fmt, *args):
        # No filenames, recognized text, invoice contents, or request bodies in logs.
        return


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("OCR_PORT", "18002"))), Handler)
    print("Local OCR listening on loopback", flush=True)
    server.serve_forever()
