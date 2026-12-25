#!/usr/bin/env python3
"""Natural-voice navigation TTS for self-hosted maps (loopback behind Caddy).

POST /speak  (text/plain, <= 600 chars) -> audio/wav (24 kHz mono 16-bit PCM)
GET  /health -> {"ok": true, "voice": "...", "greek_voice": "..."}

All speech uses the same Kokoro-82M voice. Greek-script passages (Athens street
names, or full Greek directions) are converted to Greek IPA with espeak-ng and
injected as Kokoro phoneme overrides, so the English and Greek parts flow in
one voice and one clip. Rendered phrases are cached in memory. The PWA falls
back to the browser SpeechSynthesis voice if this service is unreachable.
"""
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from kokoro import KPipeline

HOST = os.environ.get("MAPS_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("MAPS_TTS_PORT", "8084"))
VOICE = os.environ.get("MAPS_TTS_VOICE", "af_heart")
SPEED = float(os.environ.get("MAPS_TTS_SPEED", "1.0"))
ESPEAK_BIN = os.environ.get("MAPS_ESPEAK_BIN", "espeak-ng")
SAMPLE_RATE = 24000
MAX_CHARS = 600
CACHE_MAX = 64
CACHE = OrderedDict()
CACHE_LOCK = threading.Lock()
GEN_LOCK = threading.Lock()

# A run of Greek words (Athens street names, or whole Greek sentences).
GREEK_RUN_RE = re.compile(r"[\u0370-\u03ff\u1f00-\u1fff]+(?:[ \t]+[\u0370-\u03ff\u1f00-\u1fff]+)*")
STATIC_PHRASES = (
    "Navigation ready.",
    "Navigation started",
    "Voice on",
    "Rerouting.",
    "You have arrived.",
)

print(f"maps-tts: loading Kokoro voice={VOICE} speed={SPEED}", flush=True)
PIPELINE = KPipeline(lang_code="a")
KOKORO_CHARS = set(PIPELINE.model.vocab)


def greek_ipa(text):
    if not shutil.which(ESPEAK_BIN) and not os.path.exists(ESPEAK_BIN):
        raise RuntimeError(f"espeak-ng binary not found: {ESPEAK_BIN}")
    proc = subprocess.run(
        [ESPEAK_BIN, "-v", "el", "-q", "--ipa", text],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr[-300:])
    ipa = proc.stdout.replace("_", "")
    # Kokoro only accepts symbols present in its phoneme vocabulary.
    ipa = "".join(c for c in ipa if c in KOKORO_CHARS or c.isspace())
    ipa = re.sub(r"\s+", " ", ipa).strip()
    if not ipa:
        raise RuntimeError(f"empty Greek phonemes for {text!r}")
    return ipa


def mark_greek(text):
    def repl(m):
        return f"[{m.group(0)}](/{greek_ipa(m.group(0))}/)"

    return GREEK_RUN_RE.sub(repl, text)


def render(text):
    chunks = []
    for result in PIPELINE(mark_greek(text), voice=VOICE, speed=SPEED):
        chunks.append(result.audio.detach().cpu().numpy())
    if not chunks:
        raise RuntimeError("empty synthesis result")
    pcm = np.clip(np.concatenate(chunks), -1.0, 1.0)
    pcm16 = (pcm * 32767.0).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm16.tobytes())
    return out.getvalue()


def synth(text):
    with CACHE_LOCK:
        hit = CACHE.get(text)
        if hit is not None:
            CACHE.move_to_end(text)
            return hit
    with GEN_LOCK:
        with CACHE_LOCK:
            hit = CACHE.get(text)
            if hit is not None:
                CACHE.move_to_end(text)
                return hit
        wav = render(text)
        with CACHE_LOCK:
            CACHE[text] = wav
            if len(CACHE) > CACHE_MAX:
                CACHE.popitem(last=False)
        return wav


def clean_text(raw):
    text = str(raw or "").strip()
    text = re.sub(r"\s+", " ", text)
    return text[:MAX_CHARS].strip()


class Handler(BaseHTTPRequestHandler):
    server_version = "maps-tts"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def send_headers(self, code, content_type, length):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_headers(code, "application/json; charset=utf-8", len(body))
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path not in ("/", "/health", "/health/"):
            self.send_json(404, {"error": "not found"})
            return
        with CACHE_LOCK:
            cached = len(CACHE)
        self.send_json(200, {
            "ok": True,
            "voice": VOICE,
            "greek_voice": f"{VOICE} (espeak-ng el IPA)",
            "cached": cached,
        })

    def do_POST(self):
        path, _, query = self.path.partition("?")
        if path not in ("/", "/speak", "/speak/"):
            self.send_json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > 4096:
            self.send_json(413 if length > 4096 else 400, {"error": "bad text length"})
            return
        try:
            raw = self.rfile.read(length).decode("utf-8", "replace")
        except OSError:
            self.send_json(400, {"error": "could not read body"})
            return
        text = clean_text(raw)
        if not text:
            self.send_json(400, {"error": "empty text"})
            return
        try:
            wav = synth(text)
        except Exception as exc:  # noqa: BLE001 - report failure, browser falls back
            sys.stderr.write(f"maps-tts: synthesis failed: {exc}\n")
            self.send_json(500, {"error": "synthesis failed"})
            return
        if "warm=1" in query.split("&"):
            # Prefetch request: render into cache but skip sending audio bytes.
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        self.send_headers(200, "audio/wav", len(wav))
        try:
            self.wfile.write(wav)
        except BrokenPipeError:
            pass


def main():
    # Warm the model and fixed UI phrases before accepting requests.
    for phrase in STATIC_PHRASES:
        try:
            synth(phrase)
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"maps-tts: warmup failed for {phrase!r}: {exc}\n")
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"maps-tts: listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
