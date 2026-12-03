"""FastAPI server wrapping an onnx-asr model (NVIDIA Parakeet by default)
behind the OpenAI-compatible audio transcription API.

Endpoints:
    POST /v1/audio/transcriptions  - multipart upload, returns {"text": ...}
    GET  /v1/models                - lists the loaded model
    GET  /health                   - liveness probe (the server only listens once the
                                     model is loaded)

Every request passes RequestGuard first: a Host allowlist (against DNS
rebinding), an optional API key, and for uploads a body-size cap and a bounded
queue, all enforced before any of the body is read.
"""

from __future__ import annotations

import io
import ipaddress
import logging
import os
import secrets
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import anyio.from_thread
import anyio.to_thread
import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import chunking
from .model_dir import prepare_model_dir

logger = logging.getLogger("earheart_stt")

TRANSCRIPTIONS_PATH = "/v1/audio/transcriptions"
# Host names a loopback-bound server answers to (see allowed_hosts_for).
LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "::1")
# Transcriptions admitted at once: the one being decoded plus those waiting
# for it. Past this the server answers 503 instead of queueing without bound.
MAX_PENDING_TRANSCRIPTIONS = 4
# Retry-After on a 503: roughly one long transcription.
BUSY_RETRY_AFTER_SEC = 10


@dataclass
class ServerConfig:
    model: str = "nemo-parakeet-tdt-0.6b-v3"
    quantization: str | None = None
    provider: str = "cpu"
    cache_dir: str | None = None
    # When set, every endpoint but /health requires `Authorization: Bearer <key>`.
    api_key: str | None = None
    # Host header names (no port; IPv6 without brackets) the server answers
    # to; "*" allows any. Loopback names only by default.
    allowed_hosts: list[str] = field(default_factory=lambda: list(LOOPBACK_HOSTS))
    max_pending: int = MAX_PENDING_TRANSCRIPTIONS


PROVIDER_MAP = {
    "cpu": ["CPUExecutionProvider"],
    "cuda": ["CUDAExecutionProvider", "CPUExecutionProvider"],
    "tensorrt": [
        "TensorrtExecutionProvider",
        "CUDAExecutionProvider",
        "CPUExecutionProvider",
    ],
    "coreml": ["CoreMLExecutionProvider", "CPUExecutionProvider"],
    "directml": ["DmlExecutionProvider", "CPUExecutionProvider"],
}


def load_asr_model(config: ServerConfig):
    if config.provider not in PROVIDER_MAP:
        raise ValueError(f"Unknown provider {config.provider!r}")
    providers = PROVIDER_MAP[config.provider]

    if config.cache_dir is not None:
        # huggingface_hub reads HF_HUB_CACHE when its constants module is
        # imported, and onnx-asr imports huggingface_hub lazily on first
        # download — so set the env var before importing onnx_asr. This turns
        # --cache-dir into a real download cache root that several models can
        # share, instead of onnx-asr's model-files directory.
        # The var is process-global and never cleared: load_asr_model runs
        # once per process (lifespan), and huggingface_hub bakes HF_HUB_CACHE
        # into a module constant at first import, so clearing it later would
        # have no effect anyway.
        os.environ["HF_HUB_CACHE"] = str(Path(config.cache_dir).expanduser())

    # Before importing onnx_asr, which imports onnxruntime itself and would
    # fail with a bare ModuleNotFoundError when neither extra is installed.
    check_provider_available(providers[0])
    import onnx_asr

    logger.info(
        "Loading model %s (quantization=%s, providers=%s) — first run downloads it...",
        config.model,
        config.quantization,
        providers,
    )
    started = time.monotonic()
    # A directory ONNX Runtime accepts the external data in, when the cache
    # layout would make it reject the model (see model_dir).
    model_dir = prepare_model_dir(config.model, config.quantization)
    path_args = () if model_dir is None else (str(model_dir),)
    model = onnx_asr.load_model(
        config.model,
        *path_args,
        quantization=config.quantization,
        providers=providers,
    )
    logger.info("Model ready in %.1fs", time.monotonic() - started)
    return model


def check_provider_available(provider: str) -> None:
    """Fail at startup rather than let ONNX Runtime fall back to CPU silently."""
    try:
        import onnxruntime
    except ImportError:
        raise RuntimeError(
            "ONNX Runtime is not installed: install earheart-stt with the `cpu` "
            "or the `gpu` extra (see the README)"
        ) from None
    available = onnxruntime.get_available_providers()
    if provider not in available:
        raise RuntimeError(
            f"{provider} is not available in this ONNX Runtime build "
            f"(available: {', '.join(available)}); see the README's GPU section"
        )


def honours_language(asr) -> bool:
    """Whether a model's recognize() honours the `language` kwarg.

    onnx-asr documents `language` as "only for Whisper and Canary models"
    (RecognizeOptions). Detect those by the concrete model class the adapter
    wraps, rather than by model name, so custom Hugging Face repos typed by
    their config.json are handled too.
    """
    try:
        from onnx_asr.models.nemo import NemoConformerAED
        from onnx_asr.models.whisper import WhisperHf, WhisperOrt
    except ImportError:
        # Internal module paths, pinned by the onnx-asr range in pyproject:
        # if a release moves them, stop passing `language` rather than fail.
        logger.warning("Could not detect the model family; the language field will be ignored")
        return False

    return isinstance(getattr(asr, "asr", None), (WhisperHf, WhisperOrt, NemoConformerAED))


TARGET_SAMPLE_RATE = 16000
MAX_UPLOAD_BYTES = 64 * 1024 * 1024
MAX_DECODED_BYTES = 256 * 1024 * 1024
# Room in a request body for the multipart boundaries, part headers and the
# small form fields next to the file.
MAX_FORM_OVERHEAD_BYTES = 1024 * 1024
FLOAT32_BYTES = np.dtype(np.float32).itemsize
FLOAT64_BYTES = np.dtype(np.float64).itemsize


def _undecodable(exc: Exception) -> HTTPException:
    logger.warning("Could not decode audio upload: %s", exc)
    return HTTPException(status_code=400, detail="Could not decode audio file")


def _upload_too_large() -> HTTPException:
    return HTTPException(
        status_code=413,
        detail=f"Audio upload exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB limit",
    )


def max_request_bytes() -> int:
    """Largest request body admitted: one maximal file plus multipart framing."""
    return MAX_UPLOAD_BYTES + MAX_FORM_OVERHEAD_BYTES


def _too_large() -> HTTPException:
    return HTTPException(
        status_code=413,
        detail=f"Decoded audio exceeds the {MAX_DECODED_BYTES // (1024 * 1024)} MiB limit",
    )


def resampled_frame_count(frames: int, src_rate: int, dst_rate: int) -> int:
    """Return the linear resampler's output length without float rounding drift."""
    if frames == 0 or src_rate == dst_rate:
        return frames
    numerator = frames * dst_rate
    quotient, remainder = divmod(numerator, src_rate)
    doubled_remainder = remainder * 2
    if doubled_remainder > src_rate or (doubled_remainder == src_rate and quotient % 2):
        quotient += 1
    return max(1, quotient)


def peak_working_set_bytes(frames: int, sample_rate: int, channels: int) -> int:
    """Estimate the maximum simultaneously live decode/resample arrays."""
    if frames < 0 or sample_rate <= 0 or channels <= 0:
        raise ValueError("Invalid audio metadata")

    source_bytes = frames * channels * FLOAT32_BYTES
    if channels > 1:
        # ndarray.mean(float32) produces float32, while the decoded source is
        # still referenced during the conversion.
        peak_bytes = source_bytes + frames * FLOAT32_BYTES
    else:
        peak_bytes = source_bytes

    if sample_rate == TARGET_SAMPLE_RATE or frames == 0:
        return peak_bytes

    destination_frames = resampled_frame_count(frames, sample_rate, TARGET_SAMPLE_RATE)
    # np.interp converts float32 sample values to a contiguous float64 input
    # and returns float64. During astype(float32), both are live with the
    # source waveform and both timelines. Downsampling interpolates the
    # low-passed float32 copy, which is live next to the source too (the
    # filter's own padded input is gone by then, and never outweighs this).
    filtered_bytes = frames * FLOAT32_BYTES if sample_rate > TARGET_SAMPLE_RATE else 0
    resample_bytes = (
        frames * FLOAT32_BYTES
        + filtered_bytes
        + frames * FLOAT64_BYTES
        + frames * FLOAT64_BYTES
        + destination_frames * FLOAT64_BYTES
        + destination_frames * FLOAT64_BYTES
        + destination_frames * FLOAT32_BYTES
    )
    return max(peak_bytes, resample_bytes)


def maximum_admitted_frames(sample_rate: int, channels: int) -> int:
    """Largest advertised frame count whose one-frame read probe is safe."""
    if sample_rate <= 0 or channels <= 0:
        raise ValueError("Invalid audio metadata")
    if peak_working_set_bytes(1, sample_rate, channels) > MAX_DECODED_BYTES:
        return -1

    # Every frame includes at least one float32 sample, so this is a safe
    # finite upper bound. Binary search keeps the admission calculation pure.
    low = 0
    high = MAX_DECODED_BYTES // FLOAT32_BYTES
    while low < high:
        midpoint = (low + high + 1) // 2
        if peak_working_set_bytes(midpoint + 1, sample_rate, channels) <= MAX_DECODED_BYTES:
            low = midpoint
        else:
            high = midpoint - 1
    return low


def decode_audio(data: bytes) -> tuple[np.ndarray, int]:
    """Decode an uploaded audio file to float32 mono, bounded before decode."""
    buffer = io.BytesIO(data)
    try:
        info = sf.info(buffer)
    except Exception as exc:
        raise _undecodable(exc) from exc

    if (
        not isinstance(info.frames, (int, np.integer))
        or not isinstance(info.channels, (int, np.integer))
        or not isinstance(info.samplerate, (int, np.integer))
        or info.frames < 0
    ):
        raise _undecodable(ValueError("Invalid audio metadata"))
    try:
        max_frames = maximum_admitted_frames(info.samplerate, info.channels)
    except ValueError as exc:
        raise _undecodable(exc) from exc
    if max_frames < 0 or info.frames > max_frames:
        raise _too_large()

    buffer.seek(0)
    try:
        waveform, sample_rate = sf.read(buffer, dtype="float32", frames=max_frames + 1)
    except Exception as exc:
        raise _undecodable(exc) from exc

    if waveform.shape[0] > max_frames:
        raise _too_large()

    if waveform.ndim > 1:
        waveform = waveform.mean(axis=1)
    return waveform, sample_rate


# Downsampling low-passes first, or everything between the target's Nyquist
# frequency and the source's folds back into the speech band. The passband
# ends at this fraction of the target's Nyquist (6.4 kHz for 16 kHz), and the
# filter is long enough to be in its stopband by the Nyquist frequency itself.
LOWPASS_PASSBAND = 0.8
# Transition width of a Blackman-windowed sinc, in cycles per sample x taps.
BLACKMAN_TRANSITION = 5.5


def lowpass_taps(src_rate: int, dst_rate: int) -> np.ndarray:
    """A windowed-sinc low-pass for decimating src_rate audio to dst_rate."""
    nyquist = dst_rate / 2
    cutoff = LOWPASS_PASSBAND * nyquist
    transition = nyquist - cutoff
    count = int(np.ceil(BLACKMAN_TRANSITION * src_rate / transition)) | 1  # odd: symmetric
    # Centre the transition band on the cutoff the stopband needs.
    centre = (cutoff + nyquist) / 2 / src_rate
    n = np.arange(count) - (count - 1) / 2
    taps = 2 * centre * np.sinc(2 * centre * n) * np.blackman(count)
    return (taps / taps.sum()).astype(np.float32)


def lowpass(waveform: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    """Band-limit float32 audio for dst_rate, keeping its length and dtype.

    The edges are extended by odd reflection, which a straight line passes
    through unchanged, so a clip's ends aren't pulled toward zero.
    """
    taps = lowpass_taps(src_rate, dst_rate)
    # A clip no longer than the filter (a few milliseconds) is left as it is:
    # there is nothing in it to fold back, and its reflections would be
    # mostly made up.
    if waveform.shape[0] <= taps.shape[0]:
        return waveform
    half = (taps.shape[0] - 1) // 2
    padded = np.pad(waveform, half, mode="reflect", reflect_type="odd")
    filtered = np.convolve(padded, taps, mode="valid")
    return filtered.astype(np.float32, copy=False)


def resample_linear(waveform: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    """Linear resampler, band-limited first when downsampling."""
    if src_rate == dst_rate:
        return waveform
    if src_rate > dst_rate:
        waveform = lowpass(waveform, src_rate, dst_rate)
    duration = waveform.shape[0] / src_rate
    # A non-empty clip shorter than half a destination sample would otherwise
    # round down to zero after it already passed the endpoint's empty check.
    dst_len = resampled_frame_count(waveform.shape[0], src_rate, dst_rate)
    src_t = np.linspace(0.0, duration, num=waveform.shape[0], endpoint=False)
    dst_t = np.linspace(0.0, duration, num=dst_len, endpoint=False)
    return np.interp(dst_t, src_t, waveform).astype(np.float32)


def read_upload(file: UploadFile) -> bytes:
    """Read one upload without allowing an unbounded in-memory allocation."""
    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise _upload_too_large()
    return data


def _host_name(header: str) -> str:
    """The host part of a Host header (or bind address), lower-cased, IPv6 unbracketed."""
    header = header.strip().lower()
    if header.startswith("["):
        end = header.find("]")
        return header[1:end] if end > 0 else header
    # More than one colon without brackets is a bare IPv6 address, not host:port.
    return header.rsplit(":", 1)[0] if header.count(":") == 1 else header


def _ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(_host_name(host))
    except ValueError:
        return None


def is_loopback_bind(host: str) -> bool:
    ip = _ip(host)
    return _host_name(host) == "localhost" or (ip is not None and ip.is_loopback)


def is_wildcard_bind(host: str) -> bool:
    ip = _ip(host)
    return ip is not None and ip.is_unspecified


def allowed_hosts_for(bind: str, extra: list[str]) -> list[str]:
    """Host header names to accept for a server bound to `bind`.

    Loopback names always; the bind address itself when it is anything but
    the three loopback names; plus `extra`. A wildcard bind (0.0.0.0, ::)
    without `extra` cannot know which names clients will use, so it accepts
    any Host (the CLI warns about that).
    """
    bind_host = _host_name(bind)
    extra_hosts = [_host_name(host) for host in extra]
    if is_wildcard_bind(bind_host) and not extra_hosts:
        return ["*"]
    hosts = list(LOOPBACK_HOSTS)
    if not is_wildcard_bind(bind_host):
        extra_hosts.insert(0, bind_host)
    hosts.extend(host for host in dict.fromkeys(extra_hosts) if host not in hosts)
    return hosts


@dataclass
class TranscriptionQueue:
    """Transcriptions admitted and not yet answered.

    Only touched on the event loop, so it needs no lock.
    """

    pending: int = 0


def _reject(status: int, detail: str, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status, headers=headers)


class RequestGuard:
    """ASGI middleware that runs before any request body is read.

    1. Host allowlist: a DNS-rebinding page reaches 127.0.0.1 under its own
       host name, so a Host outside `allowed_hosts` is refused.
    2. API key, when configured, for everything but /health.
    3. For uploads: a declared Content-Length over the cap is refused, a
       streamed body stops being read once it passes the cap (Starlette would
       otherwise spool an unbounded file part to disk before the handler
       runs), and at most `max_pending` transcriptions are admitted at once.
    """

    def __init__(self, app: ASGIApp, config: ServerConfig, queue: TranscriptionQueue) -> None:
        self.app = app
        self.config = config
        self.queue = queue
        self.allow_any_host = "*" in config.allowed_hosts
        self.allowed_hosts = {_host_name(host) for host in config.allowed_hosts}
        self.expected_auth = (
            f"Bearer {config.api_key}".encode() if config.api_key is not None else None
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        host = _host_name(headers.get("host", ""))
        if not self.allow_any_host and host not in self.allowed_hosts:
            await _reject(400, "Invalid host header")(scope, receive, send)
            return
        if self.expected_auth is not None and scope["path"] != "/health":
            given = headers.get("authorization", "").encode()
            if not secrets.compare_digest(given, self.expected_auth):
                response = _reject(
                    401, "Invalid or missing API key", {"WWW-Authenticate": "Bearer"}
                )
                await response(scope, receive, send)
                return
        if scope["path"] != TRANSCRIPTIONS_PATH or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return

        limit = max_request_bytes()
        declared = headers.get("content-length", "")
        if declared.isdigit() and int(declared) > limit:
            await _reject(413, _upload_too_large().detail)(scope, receive, send)
            return
        if self.queue.pending >= self.config.max_pending:
            busy = {"Retry-After": str(BUSY_RETRY_AFTER_SEC)}
            await _reject(503, "Server busy, try again later", busy)(scope, receive, send)
            return

        received = 0

        async def capped_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # FastAPI re-raises an HTTPException from body parsing, so
                    # this becomes the 413 response and nothing more is read.
                    raise _upload_too_large()
            return message

        self.queue.pending += 1
        try:
            await self.app(scope, capped_receive, send)
        finally:
            self.queue.pending -= 1


def create_app(config: ServerConfig | None = None) -> FastAPI:
    config = config or ServerConfig()
    state: dict = {}
    inference_lock = threading.Lock()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # In a worker thread: a first run downloads the model, and on the event
        # loop that would leave signals and shutdown unanswered meanwhile.
        state["model"] = await anyio.to_thread.run_sync(load_asr_model, config)
        state["honours_language"] = honours_language(state["model"])
        yield

    app = FastAPI(title="earheart-stt", lifespan=lifespan)
    app.add_middleware(RequestGuard, config=config, queue=TranscriptionQueue())

    # async: they do no blocking work, so they never wait for a threadpool
    # thread behind queued transcriptions.
    @app.get("/health")
    async def health():
        return {"status": "ok", "model": config.model}

    @app.get("/v1/models")
    async def models():
        return {
            "object": "list",
            "data": [{"id": config.model, "object": "model", "owned_by": "earheart-stt"}],
        }

    def run_transcription(
        request: Request, file: UploadFile, kwargs: dict[str, Any], language: str
    ) -> tuple[str, float, float] | None:
        """The blocking part of a transcription, run in the threadpool.

        RequestGuard bounds how many of these exist, so waiting ones cannot
        use up the threadpool. Returns None when the client went away while
        this one waited for its turn.
        """
        asr = state["model"]
        # The entire decoded/resampling working set must be serialized too,
        # not only onnxruntime inference.
        with inference_lock:
            if anyio.from_thread.run(request.is_disconnected):
                return None
            waveform, sample_rate = decode_audio(read_upload(file))
            if waveform.shape[0] == 0:
                raise HTTPException(status_code=400, detail="Empty audio file")
            waveform = resample_linear(waveform, sample_rate, TARGET_SAMPLE_RATE)
            started = time.monotonic()
            try:
                # Long audio is decoded in pieces cut at pauses (see chunking.py).
                text = chunking.transcribe(asr, waveform, TARGET_SAMPLE_RATE, kwargs)
            except Exception as exc:
                if isinstance(exc, KeyError) and exc.args == (f"<|{language}|>",):
                    # e.g. a language code the model doesn't support.
                    raise HTTPException(
                        status_code=400, detail=f"Unsupported language {language[:32]!r}"
                    ) from None
                logger.exception("Transcription failed")
                raise HTTPException(status_code=500, detail="Transcription failed") from None
        return text, waveform.shape[0] / TARGET_SAMPLE_RATE, time.monotonic() - started

    @app.post(TRANSCRIPTIONS_PATH)
    async def transcribe(
        request: Request,
        file: UploadFile = File(...),
        model: str = Form(""),  # accepted for API compatibility; ignored
        # Passed to recognize() only for models that honour it (Whisper and
        # Canary); ignored — and echoed as "auto" in verbose_json — for others.
        language: str = Form(""),
        response_format: str = Form("json"),
    ):
        if response_format not in ("json", "text", "verbose_json"):
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported response_format {response_format!r} "
                "(supported: json, text, verbose_json)",
            )

        kwargs = {}
        if language and state["honours_language"]:
            kwargs["language"] = language
        result = await run_in_threadpool(run_transcription, request, file, kwargs, language)
        if result is None:
            logger.info("Client disconnected while queued; skipped its transcription")
            # 499, nginx's "client closed request": nobody is left to read it.
            return Response(status_code=499)
        text, audio_seconds, elapsed = result
        logger.info(
            "Transcribed %.1fs of audio in %.2fs (%.0fx realtime)",
            audio_seconds,
            elapsed,
            audio_seconds / elapsed if elapsed > 0 else 0,
        )

        if response_format == "text":
            return PlainTextResponse(text)
        if response_format == "verbose_json":
            return {
                "task": "transcribe",
                "duration": audio_seconds,
                "language": (language if (language and state["honours_language"]) else "auto"),
                "text": text,
            }
        return {"text": text}

    return app
