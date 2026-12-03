"""Exercise the real multipart endpoints without loading a speech engine."""

import asyncio
import inspect
import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import Mock

import anyio
import httpx
import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from earheart_stt import server

BASE_URL = "http://127.0.0.1:8484"


def wav(samples=None, rate=16000):
    if samples is None:
        samples = np.zeros(1600, dtype=np.float32)
    output = io.BytesIO()
    sf.write(output, samples, rate, format="WAV", subtype="FLOAT")
    return output.getvalue()


def transcribe(client, audio=None, **fields):
    return client.post(
        "/v1/audio/transcriptions",
        files={"file": ("speech.wav", wav() if audio is None else audio, "audio/wav")},
        data=fields,
    )


@pytest.fixture(autouse=True)
def loader(monkeypatch):
    # Every test is guarded, including tests that don't enter the lifespan.
    # An accidental unconfigured startup fails instead of downloading weights.
    fake = Mock(side_effect=AssertionError("Test must supply a fake recognizer"))
    monkeypatch.setattr(server, "load_asr_model", fake)
    return fake


@pytest.fixture
def recognizer():
    return SimpleNamespace(recognize=Mock(return_value="  Hello world. \n"))


@pytest.fixture
def client_factory(loader):
    @contextmanager
    def start(recognizer, config=None):
        loader.side_effect = None
        loader.return_value = recognizer
        # The server only answers requests addressed to an allowed Host; the
        # default allowlist is loopback, so address it like a local client.
        with TestClient(server.create_app(config), base_url=BASE_URL) as client:
            yield client

    return start


@pytest.fixture
def client(client_factory, recognizer):
    with client_factory(recognizer) as client:
        yield client


@pytest.fixture
def read_spy(monkeypatch):
    """Record sf.read calls while delegating to the real decoder."""
    real_read = server.sf.read
    calls = []

    def spy(*args, **kwargs):
        calls.append(1)
        return real_read(*args, **kwargs)

    monkeypatch.setattr(server.sf, "read", spy)
    return calls


def test_startup_and_discovery(client_factory, recognizer, loader):
    config = server.ServerConfig(model="test-model")
    with client_factory(recognizer, config) as client:
        loader.assert_called_once_with(config)
        health = client.get("/health")
        assert health.status_code == 200
        assert health.json() == {"status": "ok", "model": "test-model"}
        models = client.get("/v1/models")
        assert models.status_code == 200
        assert models.json() == {
            "object": "list",
            "data": [{"id": "test-model", "object": "model", "owned_by": "earheart-stt"}],
        }


@pytest.mark.parametrize("response_format", [None, "json", "text", "verbose_json"])
def test_response_formats(client, recognizer, response_format):
    fields = {"model": "client-model-is-ignored"}
    if response_format is not None:
        fields["response_format"] = response_format
    response = transcribe(client, **fields)
    assert response.status_code == 200
    if response_format == "text":
        assert response.headers["content-type"] == "text/plain; charset=utf-8"
        assert response.text == "Hello world."
    else:
        assert response.headers["content-type"] == "application/json"
        expected = {"text": "Hello world."}
        if response_format == "verbose_json":
            expected.update(task="transcribe", duration=0.1, language="auto")
        assert response.json() == expected
    recognizer.recognize.assert_called_once()
    assert recognizer.recognize.call_args.kwargs == {"sample_rate": 16000}


@pytest.mark.parametrize("response_format", ["srt", "vtt", "JSON"])
def test_unsupported_response_format(client, recognizer, response_format):
    response = transcribe(client, response_format=response_format)
    assert response.status_code == 400
    assert response.json()["detail"] == (
        f"Unsupported response_format {response_format!r} (supported: json, text, verbose_json)"
    )
    recognizer.recognize.assert_not_called()


@pytest.mark.parametrize("audio", [b"", b"not an audio file"])
def test_invalid_audio(client, recognizer, audio, caplog):
    response = transcribe(client, audio)
    assert response.status_code == 400
    assert response.json() == {"detail": "Could not decode audio file"}
    recognizer.recognize.assert_not_called()
    assert "Could not decode audio upload" in caplog.text


def test_read_failure_returns_fixed_message(client, recognizer, monkeypatch, caplog):
    # Valid metadata, then a read failure: exercise the sf.read error branch,
    # which must also return the fixed message and keep the raw text server-side.
    def boom(*args, **kwargs):
        raise RuntimeError("sentinel-libsndfile-detail")

    monkeypatch.setattr(server.sf, "read", boom)
    response = transcribe(client, wav())

    assert response.status_code == 400
    assert response.json() == {"detail": "Could not decode audio file"}
    assert "sentinel-libsndfile-detail" not in response.text
    recognizer.recognize.assert_not_called()
    assert "Could not decode audio upload" in caplog.text


def test_empty_wav(client, recognizer):
    response = transcribe(client, wav(np.zeros(0, dtype=np.float32)))
    assert response.status_code == 400
    assert response.json() == {"detail": "Empty audio file"}
    recognizer.recognize.assert_not_called()


def test_missing_upload(client, recognizer):
    assert client.post("/v1/audio/transcriptions").status_code == 422
    recognizer.recognize.assert_not_called()


def test_oversized_upload_is_rejected_before_decode(client, recognizer, monkeypatch):
    monkeypatch.setattr(server, "MAX_UPLOAD_BYTES", 1024 * 1024)
    response = transcribe(client, b"x" * (1024 * 1024 + 1))
    assert response.status_code == 413
    assert response.json() == {"detail": "Audio upload exceeds the 1 MiB limit"}
    recognizer.recognize.assert_not_called()


def test_decoded_size_rejected_before_decode(client, recognizer, monkeypatch, read_spy):
    # 300 s of silence encodes to a few bytes of FLAC but decodes to 4.8M
    # float32 frames; the decoded budget must reject it before sf.read runs.
    monkeypatch.setattr(server, "MAX_DECODED_BYTES", 16 * 1024 * 1024)
    silent = io.BytesIO()
    sf.write(silent, np.zeros(300 * 16000, dtype=np.float32), 16000, format="FLAC")

    response = transcribe(client, silent.getvalue())

    assert response.status_code == 413
    assert response.json() == {"detail": "Decoded audio exceeds the 16 MiB limit"}
    assert read_spy == []
    recognizer.recognize.assert_not_called()


def test_decode_is_bounded_when_header_underreports(client, recognizer, monkeypatch):
    # A malformed header that under-reports frames must not let an oversized
    # decode through: the bounded sf.read still catches it.
    monkeypatch.setattr(server, "MAX_DECODED_BYTES", 1024)
    monkeypatch.setattr(
        server.sf, "info", lambda buffer: SimpleNamespace(frames=1, channels=1, samplerate=16000)
    )

    response = transcribe(client, wav(np.zeros(1600, dtype=np.float32)))

    assert response.status_code == 413
    assert "Decoded audio exceeds" in response.json()["detail"]
    recognizer.recognize.assert_not_called()


def test_low_rate_audio_is_bounded_by_projected_output(client, recognizer, monkeypatch, read_spy):
    # 25 s of 8 kHz silence fits the source-frame budget (800 KB) but projects
    # to 400k 16 kHz frames (1.6 MB) after resampling — reject it before decode.
    monkeypatch.setattr(server, "MAX_DECODED_BYTES", 1024 * 1024)
    silent = io.BytesIO()
    sf.write(silent, np.zeros(200000, dtype=np.float32), 8000, format="FLAC")

    response = transcribe(client, silent.getvalue())

    assert response.status_code == 413
    assert response.json() == {"detail": "Decoded audio exceeds the 1 MiB limit"}
    assert read_spy == []
    recognizer.recognize.assert_not_called()


@pytest.mark.parametrize(
    ("frames", "rate", "channels", "expected"),
    [
        # 8 kHz -> 16 kHz: source, np.interp's float64 sample conversion,
        # two float64 timelines, float64 result, and float32 output are live.
        (100, 8000, 1, 6000),
        # 48 kHz -> 16 kHz exercises downsample frame rounding, and adds the
        # low-passed float32 copy the interpolation reads.
        (300, 48000, 1, 9200),
        # Same-rate stereo never enters the resampler, but downmix temporarily
        # retains the decoded two-channel source.
        (100, 16000, 2, 1200),
    ],
)
def test_peak_working_set_accounts_for_live_resampling_arrays(frames, rate, channels, expected):
    assert server.peak_working_set_bytes(frames, rate, channels) == expected


@pytest.mark.parametrize("rate, frames", [(8000, 100), (48000, 300)])
def test_complete_working_set_rejects_before_read_at_rate_boundaries(
    client, recognizer, monkeypatch, read_spy, rate, frames
):
    budget = server.peak_working_set_bytes(frames, rate, 1)
    monkeypatch.setattr(server, "MAX_DECODED_BYTES", budget)
    silent = io.BytesIO()
    sf.write(silent, np.zeros(frames, dtype=np.float32), rate, format="FLAC")

    # The one-frame lying-header probe also belongs to the budget, so an
    # otherwise exact nominal boundary is rejected before sf.read.
    response = transcribe(client, silent.getvalue())

    assert response.status_code == 413
    assert read_spy == []
    recognizer.recognize.assert_not_called()


@pytest.mark.parametrize("rate", [8000, 48000])
def test_admitted_read_probe_stays_inside_complete_budget(monkeypatch, rate):
    monkeypatch.setattr(server, "MAX_DECODED_BYTES", 6000)

    admitted = server.maximum_admitted_frames(rate, 1)

    assert server.peak_working_set_bytes(admitted + 1, rate, 1) <= 6000
    assert server.peak_working_set_bytes(admitted + 2, rate, 1) > 6000


def test_invalid_audio_metadata_is_undecodable(client, recognizer, monkeypatch):
    monkeypatch.setattr(
        server.sf,
        "info",
        lambda buffer: SimpleNamespace(frames=1, channels=1, samplerate=0),
    )

    response = transcribe(client, wav())

    assert response.status_code == 400
    assert response.json() == {"detail": "Could not decode audio file"}
    recognizer.recognize.assert_not_called()


@pytest.mark.parametrize("rate", [8000, 16000, 48000])
@pytest.mark.parametrize("channels", [1, 2])
def test_audio_is_mono_float32_at_16khz(client, recognizer, rate, channels):
    # A ramp has an analytic interpolation result; distinct stereo channels
    # also make it impossible to pass by keeping only one channel.
    ramp = np.arange(rate // 10, dtype=np.float32) / rate
    samples = ramp if channels == 1 else np.column_stack((ramp, ramp + 0.2))
    response = transcribe(client, wav(samples, rate), response_format="verbose_json")
    assert response.status_code == 200
    assert response.json()["duration"] == pytest.approx(0.1)
    recognizer.recognize.assert_called_once()
    args, kwargs = recognizer.recognize.call_args
    assert kwargs == {"sample_rate": 16000}
    actual = args[0]
    assert actual.dtype == np.float32
    assert actual.shape == (1600,)
    expected = np.minimum(np.arange(1600) / 16000, ramp[-1])
    if channels == 2:
        expected += 0.1
    np.testing.assert_allclose(actual, expected, atol=1e-7)


@pytest.mark.parametrize("rate", [44100, 48000])
def test_downsampling_filters_out_what_16khz_cannot_hold(rate):
    # Without a low-pass first, a 10 kHz tone folds back into the speech band
    # (to 6 kHz from 48 kHz) at full strength.
    t = np.arange(rate) / rate
    tone = (0.5 * np.sin(2 * np.pi * 10000 * t)).astype(np.float32)
    out = server.resample_linear(tone, rate, 16000)
    assert out.dtype == np.float32
    rms = float(np.sqrt(np.mean(out[400:-400] ** 2)))
    assert rms < 0.01 * float(np.sqrt(np.mean(tone**2)))


@pytest.mark.parametrize("rate", [44100, 48000])
def test_downsampling_keeps_speech_band_tones(rate):
    t = np.arange(rate) / rate
    tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
    out = server.resample_linear(tone, rate, 16000)
    rms = float(np.sqrt(np.mean(out[400:-400] ** 2)))
    assert rms == pytest.approx(float(np.sqrt(np.mean(tone**2))), rel=0.02)


@pytest.mark.parametrize("frames", [2, 10, 400])
def test_downsampling_a_clip_shorter_than_the_filter_keeps_its_length_and_level(frames):
    clip = np.full(frames, 0.25, dtype=np.float32)
    out = server.resample_linear(clip, 48000, 16000)
    assert out.shape == (server.resampled_frame_count(frames, 48000, 16000),)
    np.testing.assert_allclose(out, 0.25, atol=1e-6)


def test_resampling_keeps_a_nonempty_tiny_clip():
    waveform = np.array([0.25], dtype=np.float32)
    actual = server.resample_linear(waveform, 48000, 16000)
    assert actual.dtype == np.float32
    np.testing.assert_array_equal(actual, waveform)


def test_model_loads_off_the_event_loop(loader, recognizer, monkeypatch):
    # A first run downloads gigabytes; on the event loop that left signals and
    # shutdown unanswered until it finished.
    on_loop = []

    def load(config):
        try:
            asyncio.get_running_loop()
            on_loop.append(True)
        except RuntimeError:
            on_loop.append(False)
        return recognizer

    loader.side_effect = load
    with TestClient(server.create_app(), base_url=BASE_URL):
        pass
    assert on_loop == [False]


def test_shipped_limits_are_pinned():
    assert server.MAX_DECODED_BYTES == 256 * 1024 * 1024
    assert server.MAX_UPLOAD_BYTES == 64 * 1024 * 1024


@pytest.mark.parametrize("honours", [False, True])
def test_supported_language(client_factory, recognizer, monkeypatch, honours):
    monkeypatch.setattr(server, "honours_language", lambda asr: honours)
    with client_factory(recognizer) as client:
        response = transcribe(client, language="ro", response_format="verbose_json")
    assert response.status_code == 200
    if honours:
        assert response.json()["language"] == "ro"
        assert recognizer.recognize.call_args.kwargs == {
            "sample_rate": 16000,
            "language": "ro",
        }
    else:
        assert response.json()["language"] == "auto"
        assert recognizer.recognize.call_args.kwargs == {"sample_rate": 16000}


def test_unsupported_language(client_factory, recognizer, monkeypatch):
    monkeypatch.setattr(server, "honours_language", lambda asr: True)
    recognizer.recognize.side_effect = KeyError("<|xx|>")
    with client_factory(recognizer) as client:
        response = transcribe(client, language="xx")
    assert response.status_code == 400
    assert response.json() == {"detail": "Unsupported language 'xx'"}
    recognizer.recognize.assert_called_once()
    assert recognizer.recognize.call_args.kwargs["language"] == "xx"


def test_internal_type_error_is_not_retried(client_factory, recognizer, monkeypatch, caplog):
    monkeypatch.setattr(server, "honours_language", lambda asr: True)
    recognizer.recognize.side_effect = TypeError("internal")
    with client_factory(recognizer) as client:
        response = transcribe(client, language="en")
    assert response.status_code == 500
    assert response.json() == {"detail": "Transcription failed"}
    recognizer.recognize.assert_called_once()
    assert "Transcription failed" in caplog.text
    assert "internal" not in response.json()["detail"]


def test_keyerror_on_non_honouring_model_is_500(client_factory, recognizer, monkeypatch):
    monkeypatch.setattr(server, "honours_language", lambda asr: False)
    recognizer.recognize.side_effect = KeyError("some token")
    with client_factory(recognizer) as client:
        response = transcribe(client, language="en")
    assert response.status_code == 500
    assert response.json() == {"detail": "Transcription failed"}
    recognizer.recognize.assert_called_once()
    assert recognizer.recognize.call_args.kwargs == {"sample_rate": 16000}


def test_unrelated_keyerror_on_honouring_model_is_500(client_factory, recognizer, monkeypatch):
    monkeypatch.setattr(server, "honours_language", lambda asr: True)
    recognizer.recognize.side_effect = KeyError("some_token_id")
    with client_factory(recognizer) as client:
        response = transcribe(client, language="en")
    assert response.status_code == 500
    assert response.json() == {"detail": "Transcription failed"}
    recognizer.recognize.assert_called_once()


def test_model_without_language_parameter(client_factory, monkeypatch):
    monkeypatch.setattr(server, "honours_language", lambda asr: False)
    calls = []

    def recognize(waveform, *, sample_rate=16000, **kwargs):
        calls.append((waveform, sample_rate, kwargs))
        return "English only."

    with client_factory(SimpleNamespace(recognize=recognize)) as client:
        response = transcribe(client, language="en")
    assert response.status_code == 200
    assert response.json() == {"text": "English only."}
    assert len(calls) == 1
    assert calls[0][1] == 16000
    assert calls[0][2] == {}


def test_honours_language_true_branch_end_to_end(client_factory, recognizer):
    # Drive the real honours_language through the lifespan wiring (no
    # monkeypatch): a Whisper-wrapping recognizer must receive and echo the hint.
    from onnx_asr.models.whisper import WhisperHf

    recognizer.asr = object.__new__(WhisperHf)
    with client_factory(recognizer) as client:
        response = transcribe(client, language="ro", response_format="verbose_json")
    assert response.status_code == 200
    assert response.json()["language"] == "ro"
    assert recognizer.recognize.call_args.kwargs == {
        "sample_rate": 16000,
        "language": "ro",
    }


@pytest.mark.parametrize("result", [None, "", " \n "])
def test_silent_recognition(client, recognizer, result):
    recognizer.recognize.return_value = result
    response = transcribe(client)
    assert response.status_code == 200
    assert response.json() == {"text": ""}


def test_concurrent_decode_is_serialized(client_factory, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    contended = threading.Event()
    decode_calls = []

    class ObservedLock:
        """Keep real locking; expose when the second request reaches it."""

        def __init__(self):
            self.lock = threading.Lock()

        def __enter__(self):
            if not self.lock.acquire(blocking=False):
                contended.set()
                self.lock.acquire()

        def __exit__(self, *exc):
            self.lock.release()

    # Replace only the server's namespace, never threading.Lock globally.
    monkeypatch.setattr(server, "threading", SimpleNamespace(Lock=ObservedLock))

    def decode(data):
        decode_calls.append(data)
        if len(decode_calls) == 1:
            entered.set()
            assert release.wait(10), "Timed out waiting to release decode"
        return np.ones(1600, dtype=np.float32), 16000

    monkeypatch.setattr(server, "decode_audio", decode)

    def recognize(waveform, *, sample_rate=16000, **kwargs):
        assert release.wait(10), "Timed out waiting to release inference"
        return "Hello."

    with client_factory(SimpleNamespace(recognize=recognize)) as client:
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(transcribe, client)
            try:
                assert entered.wait(5), "First request never entered decode"
                second = pool.submit(transcribe, client)
                assert contended.wait(5), "Second request never waited for decode"
                assert len(decode_calls) == 1
                assert not first.done()
                assert not second.done()
            finally:
                release.set()
            for future in (first, second):
                response = future.result(timeout=5)
                assert response.status_code == 200
                assert response.json() == {"text": "Hello."}
    assert len(decode_calls) == 2


def test_decode_error_releases_admission_lock(client_factory, monkeypatch):
    calls = []

    def decode(data):
        calls.append(data)
        if len(calls) == 1:
            raise server._too_large()
        return np.ones(1600, dtype=np.float32), 16000

    monkeypatch.setattr(server, "decode_audio", decode)
    with client_factory(SimpleNamespace(recognize=Mock(return_value="Hello."))) as client:
        rejected = transcribe(client)
        accepted = transcribe(client)

    assert rejected.status_code == 413
    assert accepted.status_code == 200
    assert len(calls) == 2


# --- Long audio -------------------------------------------------------------


def test_long_audio_is_transcribed_in_pieces(client_factory):
    calls = []

    def recognize(waveform, *, sample_rate=16000, **kwargs):
        calls.append(waveform.shape[0])
        return f"Part {len(calls)}."

    t = np.arange(4 * 16000, dtype=np.float32) / 16000
    burst = (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    pause = np.zeros(int(0.6 * 16000), dtype=np.float32)
    audio = np.concatenate([burst, *([pause, burst] * 11)])  # 54.6 s
    with client_factory(SimpleNamespace(recognize=recognize)) as client:
        response = transcribe(client, wav(audio), response_format="verbose_json")
    assert response.status_code == 200
    assert len(calls) == 12
    assert sum(calls) == audio.shape[0]
    assert max(calls) <= 20 * 16000
    assert response.json()["text"] == " ".join(f"Part {i}." for i in range(1, 13))
    assert response.json()["duration"] == pytest.approx(54.6)


# --- Raw ASGI driver ----------------------------------------------------------
# TestClient always sends a complete body with an accurate Content-Length and
# never disconnects, so the upload-limit and disconnect paths are driven here.


def call_asgi(app, method, path, headers, receive):
    sent = []

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
        "client": ("127.0.0.1", 50000),
        "server": ("127.0.0.1", 8484),
    }

    async def run():
        async with app.router.lifespan_context(app):
            await app(scope, receive, send)

    anyio.run(run)
    start = next(m for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return start["status"], {k.decode(): v.decode() for k, v in start["headers"]}, body


def multipart(audio):
    request = httpx.Request(
        "POST",
        BASE_URL + "/v1/audio/transcriptions",
        files={"file": ("speech.wav", audio, "audio/wav")},
    )
    return dict(request.headers), request.read()


@pytest.fixture
def started_app(loader, recognizer):
    def make(config=None):
        loader.side_effect = None
        loader.return_value = recognizer
        return server.create_app(config)

    return make


def test_declared_oversized_body_is_rejected_before_reading(started_app, recognizer):
    app = started_app()

    async def receive():
        raise AssertionError("The body must not be read")

    headers = {
        "host": "127.0.0.1:8484",
        "content-type": "multipart/form-data; boundary=x",
        "content-length": str(server.max_request_bytes() + 1),
    }
    status, _, body = call_asgi(app, "POST", "/v1/audio/transcriptions", headers, receive)
    assert status == 413
    assert json.loads(body) == {"detail": "Audio upload exceeds the 64 MiB limit"}
    recognizer.recognize.assert_not_called()


def test_streamed_oversized_body_is_cut_off(started_app, recognizer, monkeypatch):
    monkeypatch.setattr(server, "MAX_UPLOAD_BYTES", 1024 * 1024)
    app = started_app()
    chunk = b"\0" * 65536
    pulled = []
    preamble = (
        b'--x\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
        b"Content-Type: audio/wav\r\n\r\n"
    )

    async def receive():
        # A chunked upload that never ends and never declares its length.
        data = preamble if not pulled else chunk
        pulled.append(len(data))
        assert sum(pulled) < 64 * 1024 * 1024, "The server kept reading"
        return {"type": "http.request", "body": data, "more_body": True}

    headers = {"host": "127.0.0.1:8484", "content-type": "multipart/form-data; boundary=x"}
    status, _, body = call_asgi(app, "POST", "/v1/audio/transcriptions", headers, receive)
    assert status == 413
    assert json.loads(body) == {"detail": "Audio upload exceeds the 1 MiB limit"}
    assert sum(pulled) <= server.max_request_bytes() + len(chunk)
    recognizer.recognize.assert_not_called()


def test_client_gone_while_queued_is_not_transcribed(started_app, recognizer, monkeypatch):
    decoded = []
    monkeypatch.setattr(server, "decode_audio", lambda data: decoded.append(data))
    app = started_app()
    headers, body = multipart(wav())
    headers["host"] = "127.0.0.1:8484"
    messages = [{"type": "http.request", "body": body, "more_body": False}]

    async def receive():
        # The body arrives, then the client hangs up before its turn.
        return messages.pop(0) if messages else {"type": "http.disconnect"}

    status, _, _ = call_asgi(app, "POST", "/v1/audio/transcriptions", headers, receive)
    assert status == 499
    assert decoded == []
    recognizer.recognize.assert_not_called()


# --- Host allowlist and API key -------------------------------------------------


@pytest.mark.parametrize(
    "host", ["127.0.0.1:8484", "localhost:8484", "LOCALHOST", "[::1]:8484", "[::1]", "127.0.0.1"]
)
def test_loopback_hosts_are_allowed(client, host):
    assert client.get("/health", headers={"host": host}).status_code == 200


@pytest.mark.parametrize("host", ["evil.example:8484", "evil.example", "192.168.1.5:8484", ""])
def test_foreign_host_is_rejected(client, recognizer, host):
    # A DNS-rebinding page reaches 127.0.0.1 under its own name.
    for response in (
        client.get("/v1/models", headers={"host": host}),
        client.post(
            "/v1/audio/transcriptions",
            files={"file": ("speech.wav", wav(), "audio/wav")},
            headers={"host": host},
        ),
    ):
        assert response.status_code == 400
        assert response.json() == {"detail": "Invalid host header"}
    recognizer.recognize.assert_not_called()


def test_extra_allowed_host(client_factory, recognizer):
    config = server.ServerConfig(allowed_hosts=[*server.LOOPBACK_HOSTS, "stt.lan"])
    with client_factory(recognizer, config) as client:
        assert client.get("/health", headers={"host": "stt.lan:8484"}).status_code == 200
        assert client.get("/health", headers={"host": "other.lan"}).status_code == 400


def test_wildcard_allowed_host(client_factory, recognizer):
    with client_factory(recognizer, server.ServerConfig(allowed_hosts=["*"])) as client:
        assert client.get("/health", headers={"host": "anything:1"}).status_code == 200


LOOPBACK = ["localhost", "127.0.0.1", "::1"]


@pytest.mark.parametrize(
    ("bind", "extra", "expected"),
    [
        ("127.0.0.1", [], LOOPBACK),
        ("localhost", [], LOOPBACK),
        ("::1", [], LOOPBACK),
        ("127.0.0.2", [], [*LOOPBACK, "127.0.0.2"]),
        ("192.168.1.5", [], [*LOOPBACK, "192.168.1.5"]),
        ("myhost.lan", ["Other.lan"], [*LOOPBACK, "myhost.lan", "other.lan"]),
        ("0.0.0.0", [], ["*"]),
        ("::", [], ["*"]),
        ("0.0.0.0", ["[fd00::1]", "stt.lan"], [*LOOPBACK, "fd00::1", "stt.lan"]),
    ],
)
def test_allowed_hosts_for_bind_address(bind, extra, expected):
    assert server.allowed_hosts_for(bind, extra) == expected


@pytest.fixture
def keyed_client(client_factory, recognizer):
    with client_factory(recognizer, server.ServerConfig(api_key="s3cret")) as client:
        yield client


@pytest.mark.parametrize("auth", [None, "Bearer wrong", "s3cret", "Basic s3cret", "Bearer"])
def test_api_key_is_required(keyed_client, recognizer, auth):
    headers = {} if auth is None else {"authorization": auth}
    for response in (
        keyed_client.get("/v1/models", headers=headers),
        keyed_client.post(
            "/v1/audio/transcriptions",
            files={"file": ("speech.wav", wav(), "audio/wav")},
            headers=headers,
        ),
    ):
        assert response.status_code == 401
        assert response.json() == {"detail": "Invalid or missing API key"}
        assert response.headers["www-authenticate"] == "Bearer"
    recognizer.recognize.assert_not_called()


def test_api_key_accepted(keyed_client, recognizer):
    headers = {"authorization": "Bearer s3cret"}
    assert keyed_client.get("/v1/models", headers=headers).status_code == 200
    response = keyed_client.post(
        "/v1/audio/transcriptions",
        files={"file": ("speech.wav", wav(), "audio/wav")},
        headers=headers,
    )
    assert response.status_code == 200
    assert response.json() == {"text": "Hello world."}


def test_health_needs_no_api_key(keyed_client):
    assert keyed_client.get("/health").status_code == 200


# --- Queueing -------------------------------------------------------------------


def test_full_queue_is_rejected_and_health_stays_responsive(client_factory):
    entered = threading.Event()
    release = threading.Event()

    def recognize(waveform, *, sample_rate=16000, **kwargs):
        entered.set()
        assert release.wait(10), "Timed out waiting to release inference"
        return "Hello."

    config = server.ServerConfig(max_pending=1)
    with client_factory(SimpleNamespace(recognize=recognize), config) as client:
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(transcribe, client)
            try:
                assert entered.wait(5), "First request never reached inference"
                rejected = transcribe(client)
                assert rejected.status_code == 503
                assert rejected.json() == {"detail": "Server busy, try again later"}
                assert int(rejected.headers["retry-after"]) > 0
                assert client.get("/health").status_code == 200
                assert client.get("/v1/models").status_code == 200
            finally:
                release.set()
            assert first.result(timeout=5).status_code == 200
        # The slot is released once the request finishes.
        assert transcribe(client).status_code == 200


def test_status_endpoints_do_not_use_the_threadpool(client):
    routes = {route.path: route for route in client.app.routes}
    for path in ("/health", "/v1/models"):
        assert inspect.iscoroutinefunction(routes[path].endpoint), path
