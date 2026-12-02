# earheart-stt

Local, private speech-to-text server built on **NVIDIA Parakeet TDT** (via
[onnx-asr](https://github.com/istupakov/onnx-asr) and ONNX Runtime), exposing
the OpenAI-compatible transcription API:

```
POST /v1/audio/transcriptions   (multipart: file, model, language, response_format)
GET  /v1/models
GET  /health
```

Because it speaks the standard API, it works with the Earheart desktop app —
and with any other client that supports a custom OpenAI-compatible
transcription endpoint (OpenWhispr, scripts using the OpenAI SDK, `curl`, …)
and sends a format it can decode. Audio is decoded with libsndfile: WAV, FLAC,
OGG (Vorbis or Opus) and MP3 work; WebM, MP4/M4A and AAC (what a browser's
MediaRecorder usually produces) do not, and get `400`, so convert those first.
The `model` form field is accepted for compatibility and ignored: the server
transcribes with the model it was started with (`GET /v1/models` names it).

No audio ever leaves your machine.

## Quick start

Needs Python 3.11 or newer (CI tests 3.11 and 3.14).

From a checkout of this repo (with [uv](https://docs.astral.sh/uv/), recommended):

```bash
cd stt-server && uv run --extra cpu earheart-stt
```

Or without cloning, via uv's VCS support:

```bash
uvx --from "earheart-stt[cpu] @ git+https://github.com/earheart-hq/earheart#subdirectory=stt-server" earheart-stt
```

Or with pip:

```bash
pip install "./stt-server[cpu]"
earheart-stt
```

ONNX Runtime comes from an extra: `cpu` installs `onnxruntime`, `gpu` installs
`onnxruntime-gpu` (see [GPU](#gpu)). Pick exactly one: both wheels install the
same `onnxruntime` package and overwrite each other, so uv refuses to combine
them. Without either, the server refuses to start.

The first run downloads the model from Hugging Face (≈ 2.4 GB full precision,
≈ 660 MB with `--quantization int8`), then serves on
`http://127.0.0.1:8484/v1`.

ONNX Runtime refuses weights stored outside the model's own directory, which
is where huggingface_hub's shared blob store puts them. When that happens the
server hard-links the model's files into
`<cache>/models--…/earheart-stt/<revision>/` and loads from there; it only
copies them, using disk space, if hard links fail.

Test it:

```bash
curl -s http://127.0.0.1:8484/v1/audio/transcriptions \
  -F file=@speech.wav -F response_format=json
```

### Limits

Audio uploads are limited to 64 MiB (encoded). The limit is enforced while
the request arrives: a request whose `Content-Length` is over the limit (plus
1 MiB for the multipart framing) gets `413` before any of it is read, and a
streamed body without a length stops being read, with `413`, once it passes
that size.

Decoded and resampling work is capped at 256 MiB for the complete
simultaneously live working set: decoded float32 samples, downmix data, the
low-passed copy a downsample interpolates, and the linear resampler's float64
sample, timeline, and result intermediates. This permits about 70 minutes of
16 kHz mono (no resampling), about 9 minutes of 8 kHz mono, or about 3
minutes of 44.1 kHz stereo; non-16-kHz durations include their projected
16 kHz output. Uploads that exceed the bound are rejected with `413` before
decoding. The cap covers the decode only: the encoded upload (up to 64 MiB)
is held in memory next to it, so one transcription's peak is about 320 MiB
plus the model's own working memory.

Audio above 16 kHz is low-passed before it is resampled, so nothing above
8 kHz folds back into the speech band.

One transcription runs at a time. Up to 4 are admitted at once (the one
running and those waiting for it); more get `503` with a `Retry-After`
header, before their upload is read. A request whose client disconnects while
it waits is dropped without being transcribed. `/health` and `/v1/models`
answer immediately even while transcriptions are queued.

### Long audio

Parakeet loses a growing share of the words when one decode holds many
sentences: the Earheart app measured 84% of the words kept over about 2
minutes and 45% over about 5 (`docs/long-recordings.md` in the repo). So
audio longer than 20 seconds is decoded in pieces, the way the app's built-in
engine does it: cut in the middle of the pauses between utterances (at least
0.2 s of quiet), with a stretch holding under 2 s of speech kept with its
neighbour, and speech that runs 20 s without a pause cut at the quietest
moment before that. The pieces' texts are joined with a space. Audio of 20
seconds or less is decoded in one pass. Accuracy on long recordings through
this server has not been measured separately.

### Security

The server binds to `127.0.0.1` and answers only requests whose `Host` header
is `localhost`, `127.0.0.1` or `[::1]` (any port), so a web page cannot reach
it through DNS rebinding. Others get `400`.

To require a key, set `EARHEART_STT_API_KEY` (or pass `--api-key`). Every
endpoint except `/health` then needs `Authorization: Bearer <key>` and
answers `401` without it. In the Earheart app, enter the same key as the
speech-to-text API key.

Binding to another address (`--host 192.168.1.5`) also accepts that address
as a host name; add the names clients use with `--allowed-host` (repeatable,
or comma-separated in `EARHEART_STT_ALLOWED_HOSTS`). Binding to every
interface (`--host 0.0.0.0`) without `--allowed-host` accepts any host name.
The server logs a warning at startup when it listens on a non-loopback
address without an API key, and when it accepts any host name.

## Options

| Flag | Env var | Default | Notes |
| --- | --- | --- | --- |
| `--host` | `EARHEART_STT_HOST` | `127.0.0.1` | Local-only by default |
| `--port` | `EARHEART_STT_PORT` | `8484` | |
| `--model` | `EARHEART_STT_MODEL` | `nemo-parakeet-tdt-0.6b-v3` | Multilingual (25 European languages) |
| `--quantization` | `EARHEART_STT_QUANTIZATION` | full precision | `int8` is smaller and faster on CPU |
| `--provider` | `EARHEART_STT_PROVIDER` | `cpu` | `cuda`, `tensorrt`, `coreml`, `directml` (see below for what each needs) |
| `--cache-dir` | `EARHEART_STT_CACHE_DIR` | HF cache | Hugging Face cache root; several models can share it |
| `--api-key` | `EARHEART_STT_API_KEY` | none | Require `Authorization: Bearer <key>`; prefer the env var (command lines are visible to other users) |
| `--allowed-host` | `EARHEART_STT_ALLOWED_HOSTS` | loopback | Extra `Host` names to answer to; repeatable flag, comma-separated env var |

Environment variables are validated like CLI flags: an invalid
`EARHEART_STT_PROVIDER`, `EARHEART_STT_QUANTIZATION`, or `EARHEART_STT_PORT`
fails at startup with an error instead of silently falling back to CPU. The
server also refuses to start when the chosen provider is missing from the
installed ONNX Runtime (for example `--provider cuda` with the `cpu` extra).

Other models: any model supported by onnx-asr works, e.g.
`nemo-parakeet-tdt-0.6b-v2` (English-only) or
`onnx-community/whisper-large-v3-turbo`. The `language` field is only honoured
by Whisper and Canary models; for others it is ignored and `verbose_json`
reports `auto`. An unsupported language on a Whisper/Canary model returns `400`.

`GET /health` is a liveness probe — the server only starts listening once the
model has finished loading.

### GPU

```bash
cd stt-server && uv run --extra gpu earheart-stt --provider cuda
# or with pip (in an environment without the CPU `onnxruntime` wheel):
pip install "./stt-server[gpu]"
earheart-stt --provider cuda
```

What each provider needs installed (the server refuses to start when the
chosen one is missing): `cuda` the `gpu` extra plus CUDA and cuDNN;
`tensorrt` the `gpu` extra plus the TensorRT libraries; `coreml` the `cpu`
extra on macOS (the macOS `onnxruntime` wheel includes it); `directml` the
separate `onnxruntime-directml` wheel on Windows, installed in place of
either extra's.

The `gpu` extra installs only `onnxruntime-gpu`. Switching an existing
environment between the extras with uv (`uv sync --extra gpu`) removes the
other wheel; with pip, `pip uninstall onnxruntime` first.

Parakeet 0.6B runs comfortably faster than realtime on modern CPUs, so a GPU
is optional.

## Using it from other apps

Anything with a "custom OpenAI-compatible endpoint" option works. Point it at
`http://127.0.0.1:8484/v1`. Without `EARHEART_STT_API_KEY` the API key can be
anything (it is ignored); with it, use that key.

## Tests

From `stt-server/`, run `uv run --locked --extra cpu --extra test python -m pytest` (or
install `pip install -e ".[cpu,test]"` and run `python -m pytest`). The endpoint tests use
synthetic WAV uploads and replace the model loader with fake recognizers;
they do not download model weights or initialize a speech engine.
