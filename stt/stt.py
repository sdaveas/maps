#!/usr/bin/env python3
"""maps-stt: whisper.cpp HTTP sidecar for br3 Maps voice Ask Ash.

POST /transcribe  raw audio/wav (16 kHz mono 16-bit PCM, <= 15 s), Bearer token,
                  optional X-Lang: el|en
                  -> 200 {"text": "...", "language": "el"|"en"}
GET  /health      (unauthenticated) -> {"ok": true, "model": "small"}

Audio is written to a tmpfs temp file under /tmp and removed immediately after
transcription. Neither audio nor transcript text is logged.
"""
import hmac
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("STT_HOST", "127.0.0.1")
PORT = int(os.environ.get("STT_PORT", "8085"))
TOKEN = os.environ.get("ASH_TOKEN", "")
WHISPER_BIN = os.environ.get("STT_WHISPER_BIN", "whisper-cli")
MODEL = os.environ.get("STT_MODEL", "/models/ggml-small.bin")
THREADS = os.environ.get("STT_THREADS", "4")

MAX_BODY = 512 * 1024
MAX_PCM = 480000  # 15 s of 16 kHz mono PCM16 (<= 480 KB decoded)
SAMPLE_RATE = 16000
MODEL_LOCK = threading.Lock()
TAG_RE = re.compile(r"\[[A-Z_ ]+\]")
TS_RE = re.compile(r"^\[\d\d:\d\d:\d\d\.\d+\s*-->\s*\d\d:\d\d:\d\d\.\d+\]\s*")


def log(msg):
    sys.stderr.write(f"maps-stt: {msg}\n")
    sys.stderr.flush()


def parse_wav(body):
    """Validate RIFF/WAVE 16 kHz mono PCM16 and return (pcm_bytes, seconds)."""
    if len(body) < 44 or body[:4] != b"RIFF" or body[8:12] != b"WAVE":
        raise ValueError("not a RIFF/WAVE file")
    offset = 12
    fmt = None
    data = None
    while offset + 8 <= len(body):
        cid = body[offset:offset + 4]
        size = int.from_bytes(body[offset + 4:offset + 8], "little")
        start = offset + 8
        end = min(start + size, len(body))
        if cid == b"fmt " and end - start >= 16:
            fmt = body[start:end]
        elif cid == b"data":
            data = body[start:end]
            break
        offset = start + size + (size & 1)
    if fmt is None:
        raise ValueError("missing fmt chunk")
    if data is None:
        raise ValueError("missing data chunk")
    format_tag = int.from_bytes(fmt[0:2], "little")
    channels = int.from_bytes(fmt[2:4], "little")
    rate = int.from_bytes(fmt[4:8], "little")
    bits = int.from_bytes(fmt[14:16], "little")
    if format_tag != 1 or channels != 1 or rate != SAMPLE_RATE or bits != 16:
        raise ValueError("audio must be 16 kHz mono 16-bit PCM")
    data = data[:len(data) - (len(data) & 1)]
    return data, len(data) / (SAMPLE_RATE * 2)


def clean_text(stdout):
    parts = []
    for raw in (stdout or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        line = TS_RE.sub("", line)
        line = TAG_RE.sub("", line)
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            parts.append(line)
    return " ".join(parts).strip()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _json(self, code, obj, close=False):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def _content_length(self):
        try:
            return int(self.headers.get("Content-Length", ""))
        except ValueError:
            return None

    def _drain(self, length):
        if length and 0 < length <= MAX_BODY:
            try:
                self.rfile.read(length)
            except Exception:
                pass
        elif length and length > MAX_BODY:
            self.close_connection = True

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json(200, {"ok": True, "model": "small"})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        length = self._content_length()
        if path != "/transcribe":
            self._drain(length)
            self._json(404, {"error": "not found"})
            return
        started = time.time()
        status, payload, meta = self._transcribe(length)
        log(f"POST /transcribe {status} bytes={meta} ms={int((time.time() - started) * 1000)}")
        self._json(status, payload, close=self.close_connection)

    def _transcribe(self, length):
        auth = self.headers.get("Authorization") or ""
        expected = f"Bearer {TOKEN}" if TOKEN else "\0"
        if not TOKEN or not hmac.compare_digest(auth, expected):
            self._drain(length)
            return 401, {"error": "unauthorized"}, 0
        lang = self.headers.get("X-Lang")
        if lang is not None:
            lang = lang.strip().lower()
            if lang not in ("el", "en"):
                self._drain(length)
                return 400, {"error": "X-Lang must be el or en"}, 0
        if length is None:
            return 400, {"error": "Content-Length required"}, 0
        if length <= 0:
            return 400, {"error": "empty body"}, 0
        if length > MAX_BODY:
            self.close_connection = True
            return 413, {"error": "request body too large"}, length
        body = self.rfile.read(length)
        if len(body) != length:
            self.close_connection = True
            return 400, {"error": "incomplete body"}, len(body)
        try:
            pcm, seconds = parse_wav(body)
        except ValueError as exc:
            return 400, {"error": str(exc)}, len(body)
        if len(pcm) > MAX_PCM or seconds > 15.0:
            return 413, {"error": "audio longer than 15 seconds"}, len(body)
        if not os.path.isfile(MODEL):
            return 503, {"error": "speech model missing"}, len(body)
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(prefix="stt-", suffix=".wav", dir="/tmp", delete=False) as tmp:
                tmp_path = tmp.name
                tmp.write(body)
            args = [WHISPER_BIN, "-m", MODEL, "-f", tmp_path, "-t", THREADS, "-nt"]
            args += ["-l", lang if lang else "auto"]
            with MODEL_LOCK:
                proc = subprocess.run(args, capture_output=True, text=True, timeout=90)
            if proc.returncode != 0:
                log(f"whisper failed rc={proc.returncode}")
                return 500, {"error": "transcription failed"}, len(body)
            text = clean_text(proc.stdout)
            detected = lang
            if not detected:
                m = re.search(r"auto-detected language:\s*([a-zA-Z]{2,3})", proc.stderr or "")
                code = m.group(1).lower() if m else "el"
                detected = code if code in ("el", "en") else "el"
            return 200, {"text": text, "language": detected}, len(body)
        except subprocess.TimeoutExpired:
            return 500, {"error": "transcription timed out"}, len(body)
        except FileNotFoundError:
            log("whisper binary missing")
            return 500, {"error": "speech engine missing"}, len(body)
        except Exception as exc:
            log(f"transcribe error: {type(exc).__name__}")
            return 500, {"error": "transcription failed"}, len(body)
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    log(f"listening on {HOST}:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
