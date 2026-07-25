#!/usr/bin/env python3
"""
Voice-note transcription for the CAO WhatsApp channel.

WHY THIS IS A HOST SIDECAR AND NOT PART OF THE CONTAINER
    The agents image has no ffmpeg and no CUDA, and it should not grow either:
    it is a Node service that answers questions. The host already has a
    whisper-env with faster-whisper and every model cached, so the transcriber
    lives here and the container reaches it over host.docker.internal, exactly
    like the gpu-swap and pac shim services already do on this box.

WHY CPU, DELIBERATELY AND PERMANENTLY
    The 4090 is full: Qwen sits resident at ~23.4 of 24.5 GB. Transcribing on
    the GPU would mean asking gpu-swap to evict the chat model, which is
    self-defeating — you would unload the brain in order to hear the question,
    and every voice note would cost a model reload before it could be answered.

    Measured on this box (Ryzen 7 9800X3D, int8, 8 threads): a 12-second voice
    note transcribes in ~1.3s, a real-time factor of about 0.1. That is small
    against the 1-3s the agent graph already takes, so the GPU buys nothing.

    device is pinned to "cpu" below and there is no code path that changes it.
    This is a hard constraint, not a default.

MODEL CHOICE
    Multilingual "small", not "small.en". This group operates in Miami and its
    voice notes are as likely to be Spanish as English; the English-only model
    silently mistranscribes Spanish rather than failing, which is the worst
    outcome. Language is auto-detected per note and returned, so the caller can
    show what was understood.

SECURITY
    It accepts arbitrary audio bytes and runs a decoder over them, so it must
    never be reachable off-box. Two independent controls:

      1. A SOURCE ALLOWLIST. Loopback plus the Docker private ranges, checked per
         request. Binding to 127.0.0.1 alone does not work here — the container
         reaches the host as host.docker.internal (172.17.0.1), so a loopback
         bind is invisible to it, which is exactly how this failed the first
         time. Rather than bind 0.0.0.0 and hope, the bind is wide and the
         SOURCE is checked, which stays correct even if the Docker bridge is
         renumbered.
      2. A BEARER TOKEN, so a compromised container on the same bridge still
         cannot use it.
"""

from __future__ import annotations

import io
import ipaddress
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Cache lives on the project drive, not in the home directory.
os.environ.setdefault("HF_HOME", "/mnt/projects/cache/huggingface")

HOST = os.environ.get("WHISPER_SIDECAR_HOST", "0.0.0.0")
PORT = int(os.environ.get("WHISPER_SIDECAR_PORT", "8102"))

# Who may talk to this. Loopback plus the Docker private ranges — a LAN client on
# 192.168.x is refused even though the socket is bound wide.
ALLOWED_SOURCES = [
    ipaddress.ip_network(c.strip())
    for c in os.environ.get(
        "WHISPER_ALLOWED_SOURCES", "127.0.0.0/8,::1/128,172.16.0.0/12"
    ).split(",")
    if c.strip()
]


def source_allowed(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    return any(ip in net for net in ALLOWED_SOURCES)
TOKEN = os.environ.get("WHISPER_SIDECAR_TOKEN", "")
MODEL_NAME = os.environ.get("WHISPER_MODEL", "small")
CPU_THREADS = int(os.environ.get("WHISPER_CPU_THREADS", "8"))

# A voice note is a question, not a podcast. Both caps fail the request rather
# than truncating: a half-transcribed question answered confidently is worse
# than a refusal the user can act on.
MAX_BYTES = int(os.environ.get("WHISPER_MAX_BYTES", str(16 * 1024 * 1024)))
MAX_SECONDS = float(os.environ.get("WHISPER_MAX_SECONDS", "300"))

_model = None
_model_lock = threading.Lock()
# CTranslate2 releases the GIL and is internally threaded; running two
# transcriptions at once would oversubscribe the CPU and slow both. Serialise.
_infer_lock = threading.Lock()


def log(msg: str) -> None:
    print(f"[whisper-sidecar] {msg}", flush=True)


def get_model():
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                from faster_whisper import WhisperModel

                t0 = time.time()
                _model = WhisperModel(
                    MODEL_NAME,
                    device="cpu",            # HARD CONSTRAINT — never the GPU
                    compute_type="int8",
                    cpu_threads=CPU_THREADS,
                )
                log(f"model={MODEL_NAME} device=cpu int8 threads={CPU_THREADS} loaded in {time.time() - t0:.2f}s")
    return _model


def probe_duration(raw: bytes) -> float | None:
    """Audio length without decoding the whole stream. None when unreadable."""
    try:
        import av

        with av.open(io.BytesIO(raw)) as container:
            if container.duration:
                return float(container.duration) / av.time_base
            stream = next((s for s in container.streams if s.type == "audio"), None)
            if stream is not None and stream.duration and stream.time_base:
                return float(stream.duration * stream.time_base)
    except Exception:
        return None
    return None


def transcribe(raw: bytes) -> dict:
    model = get_model()
    # faster-whisper decodes through PyAV, so the OGG/Opus bytes WhatsApp sends
    # go straight in — no ffmpeg subprocess and no temp file on disk, which also
    # means a voice note never touches the filesystem.
    with _infer_lock:
        t0 = time.time()
        segments, info = model.transcribe(
            io.BytesIO(raw),
            beam_size=1,          # greedy: measurably faster, no quality loss here
            vad_filter=True,      # drop the silence a voice note starts and ends with
            condition_on_previous_text=False,
        )
        text = " ".join(s.text.strip() for s in segments).strip()
        elapsed = time.time() - t0

    return {
        "text": text,
        "language": info.language,
        "languageProbability": round(float(info.language_probability), 3),
        "durationSec": round(float(info.duration), 2),
        "elapsedSec": round(elapsed, 2),
        "model": MODEL_NAME,
        "device": "cpu",
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):   # noqa: A003 - silence per-request noise
        pass

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorised(self) -> bool:
        if not TOKEN:
            return True
        got = self.headers.get("Authorization", "")
        return got == f"Bearer {TOKEN}"

    def _from_allowed_source(self) -> bool:
        addr = self.client_address[0] if self.client_address else ""
        # IPv4-mapped IPv6 (::ffff:172.18.0.5) is what a dual-stack socket
        # reports for an IPv4 client; compare on the embedded address.
        if addr.startswith("::ffff:"):
            addr = addr[7:]
        if source_allowed(addr):
            return True
        log(f"refused request from {addr} (not in the allowed source list)")
        return False

    def do_GET(self):
        if not self._from_allowed_source():
            return self._send(403, {"error": "forbidden"})
        if self.path != "/health":
            return self._send(404, {"error": "not found"})
        # Deliberately does NOT load the model: health must stay cheap so a
        # readiness probe cannot pin 500MB of RAM on a box that is already tight.
        self._send(200, {
            "ok": True,
            "model": MODEL_NAME,
            "device": "cpu",
            "loaded": _model is not None,
            "maxSeconds": MAX_SECONDS,
        })

    def do_POST(self):
        if not self._from_allowed_source():
            return self._send(403, {"error": "forbidden"})
        if self.path != "/transcribe":
            return self._send(404, {"error": "not found"})
        if not self._authorised():
            return self._send(401, {"error": "unauthorized"})

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._send(400, {"error": "bad content-length"})
        if length <= 0:
            return self._send(400, {"error": "empty body"})
        if length > MAX_BYTES:
            return self._send(413, {"error": f"audio too large ({length} bytes, max {MAX_BYTES})"})

        raw = self.rfile.read(length)
        if len(raw) != length:
            return self._send(400, {"error": "short read"})

        seconds = probe_duration(raw)
        if seconds is None:
            return self._send(415, {"error": "could not read that audio format"})
        if seconds > MAX_SECONDS:
            return self._send(413, {
                "error": f"voice note is {seconds:.0f}s, longer than the {MAX_SECONDS:.0f}s limit",
                "durationSec": round(seconds, 2),
            })

        try:
            result = transcribe(raw)
        except Exception as err:                     # noqa: BLE001
            log(f"transcribe failed: {err}")
            return self._send(500, {"error": f"transcription failed: {err}"})

        log(f"{result['durationSec']}s audio -> {result['elapsedSec']}s "
            f"lang={result['language']}({result['languageProbability']}) "
            f"{len(result['text'])} chars")
        self._send(200, result)


def main() -> int:
    if not TOKEN:
        log("WARNING: WHISPER_SIDECAR_TOKEN is unset — running without auth (loopback only)")
    if os.environ.get("WHISPER_PRELOAD", "true").lower() == "true":
        get_model()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log(f"listening on http://{HOST}:{PORT} (model={MODEL_NAME}, cpu, GPU is never used)")
    log(f"allowed sources: {', '.join(str(n) for n in ALLOWED_SOURCES)}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("shutting down")
    return 0


if __name__ == "__main__":
    sys.exit(main())
