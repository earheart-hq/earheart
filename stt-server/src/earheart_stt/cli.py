"""Command-line entry point: `earheart-stt [options]`."""

from __future__ import annotations

import argparse
import logging
import os

from .server import PROVIDER_MAP, ServerConfig, allowed_hosts_for, create_app, is_loopback_bind

logger = logging.getLogger("earheart_stt")


def _port(value: str) -> int:
    try:
        port = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid port {value!r}") from None
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError(f"port must be 1-65535, got {port}")
    return port


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="earheart-stt",
        description=(
            "Local speech-to-text server (NVIDIA Parakeet via ONNX) with an "
            "OpenAI-compatible /v1/audio/transcriptions endpoint."
        ),
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("EARHEART_STT_HOST", "127.0.0.1"),
        help="Bind address (default: 127.0.0.1 — local only)",
    )
    parser.add_argument(
        "--port",
        type=_port,
        default=os.environ.get("EARHEART_STT_PORT", "8484"),
        help="Port (default: 8484)",
    )
    parser.add_argument(
        "--model",
        default=os.environ.get("EARHEART_STT_MODEL", "nemo-parakeet-tdt-0.6b-v3"),
        help=(
            "onnx-asr model name or Hugging Face repo id (default: "
            "nemo-parakeet-tdt-0.6b-v3, multilingual; use "
            "nemo-parakeet-tdt-0.6b-v2 for English-only)"
        ),
    )
    parser.add_argument(
        "--quantization",
        default=os.environ.get("EARHEART_STT_QUANTIZATION") or None,
        choices=["int8"],
        help="Model quantization; int8 is smaller/faster on CPU (default: full precision)",
    )
    parser.add_argument(
        "--provider",
        default=os.environ.get("EARHEART_STT_PROVIDER", "cpu"),
        choices=list(PROVIDER_MAP),
        help="ONNX Runtime execution provider (default: cpu)",
    )
    parser.add_argument(
        "--cache-dir",
        default=os.environ.get("EARHEART_STT_CACHE_DIR") or None,
        help=(
            "Hugging Face cache root (sets HF_HUB_CACHE); several models can "
            "share it (default: Hugging Face cache)"
        ),
    )
    parser.add_argument(
        "--api-key",
        default=os.environ.get("EARHEART_STT_API_KEY") or None,
        help=(
            "Require `Authorization: Bearer <key>` on every endpoint but /health "
            "(default: no key). Prefer the EARHEART_STT_API_KEY env var: "
            "command lines are visible to other local users"
        ),
    )
    parser.add_argument(
        "--allowed-host",
        action="append",
        default=[
            host.strip()
            for host in os.environ.get("EARHEART_STT_ALLOWED_HOSTS", "").split(",")
            if host.strip()
        ],
        metavar="NAME",
        help=(
            "Extra Host header name to answer to, besides localhost, 127.0.0.1, "
            "[::1] and the --host address; repeatable (env: comma-separated "
            "EARHEART_STT_ALLOWED_HOSTS). Other names are refused, which "
            "defeats DNS rebinding"
        ),
    )
    args = parser.parse_args()

    # argparse converts a string default with `type` (so a bad port in the
    # environment already fails), but never checks a default against
    # `choices`, so an environment value could carry an invalid choice
    # straight through. Validate those env-sourced fields here with the same
    # argparse error style, naming the env var that set them.
    if args.quantization not in (None, "int8"):
        parser.error(
            f"EARHEART_STT_QUANTIZATION: invalid choice {args.quantization!r} (choose from int8)"
        )
    if args.provider not in PROVIDER_MAP:
        parser.error(
            f"EARHEART_STT_PROVIDER: invalid choice {args.provider!r} "
            f"(choose from {', '.join(PROVIDER_MAP)})"
        )

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )

    allowed_hosts = allowed_hosts_for(args.host, args.allowed_host)
    if not is_loopback_bind(args.host):
        if args.api_key is None:
            logger.warning(
                "!!! Listening on %s WITHOUT AN API KEY: anyone who can reach this "
                "address can use the server. Set EARHEART_STT_API_KEY (or "
                "--api-key) unless this network is trusted.",
                args.host,
            )
        if allowed_hosts == ["*"]:
            logger.warning(
                "Bound to every interface with no --allowed-host: any Host header is "
                "accepted, so DNS rebinding is not blocked. Pass --allowed-host with "
                "the name(s) clients use."
            )

    config = ServerConfig(
        model=args.model,
        quantization=args.quantization,
        provider=args.provider,
        cache_dir=args.cache_dir,
        api_key=args.api_key,
        allowed_hosts=allowed_hosts,
    )

    import uvicorn

    uvicorn.run(create_app(config), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
