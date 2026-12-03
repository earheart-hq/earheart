"""Give ONNX Runtime a model directory whose external data it accepts.

ONNX Runtime 1.30 rejects an external-data file (`encoder-model.onnx.data`)
whose real path, symlinks resolved, is outside the directory the `.onnx` file
itself resolves into ("External data path escapes model directory"); its
session options have none to turn the check off.

The Hugging Face cache stores snapshot files as symlinks into the repo's
`blobs/` directory, which passes: both files resolve into that one directory.
But huggingface_hub's cache-wide shared blob store (on by default for Xet
files in the locked 1.32, even in a fresh cache) adds a second hop,
`blobs/<etag>` -> `<cache>/blobs/<2 hex>/<xet hash>`, so each file resolves
into its own shard directory and every full-precision Parakeet load fails.

prepare_model_dir resolves the model exactly as onnx-asr does (same download,
same cache) and, only when an external-data file would escape, hard-links the
model's files into a real directory inside the cached repo, copying where
hard links fail. onnx-asr then loads from there with `path=`.
"""

from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path

logger = logging.getLogger("earheart_stt")

# Directory, inside the cached repo, that holds one materialized directory per
# snapshot revision. huggingface_hub's cache scan only reads `snapshots/`,
# `refs/` and `blobs/`, and deleting the whole repo from the cache removes it.
MATERIALIZED_DIR_NAME = "earheart-stt"
# Suffixes onnx-asr downloads next to each `.onnx` file (its `.onnx?data`
# pattern), i.e. the files ONNX Runtime opens as external data.
EXTERNAL_DATA_SUFFIXES = (".data", "_data")


def external_data_files(onnx_file: Path) -> list[Path]:
    return [
        candidate
        for suffix in EXTERNAL_DATA_SUFFIXES
        if (candidate := onnx_file.with_name(onnx_file.name + suffix)).is_file()
    ]


def escapes_model_dir(onnx_file: Path, data_file: Path) -> bool:
    """Whether ONNX Runtime would reject data_file as escaping onnx_file's directory."""
    allowed = Path(os.path.realpath(onnx_file)).parent
    return not Path(os.path.realpath(data_file)).is_relative_to(allowed)


def model_files(resolved: dict[str, Path]) -> list[Path]:
    """The resolved files plus the external data of each `.onnx` among them."""
    files = list(resolved.values())
    for path in resolved.values():
        if path.suffix == ".onnx":
            files += external_data_files(path)
    return files


def needs_materializing(files: list[Path]) -> bool:
    return any(
        escapes_model_dir(path, data)
        for path in files
        if path.suffix == ".onnx"
        for data in external_data_files(path)
    )


def _place(source: Path, target: Path) -> None:
    """Hard-link (or copy) source's real file to target, atomically."""
    real = Path(os.path.realpath(source))
    if target.exists() and (
        os.path.samefile(real, target) or real.stat().st_size == target.stat().st_size
    ):
        # Contents are fixed per revision; the size check only catches a file
        # replaced by something else, since every write lands via os.replace.
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.unlink(missing_ok=True)
    try:
        os.link(real, tmp)
    except OSError:
        logger.warning("Cannot hard-link %s; copying it to %s", real, target)
        shutil.copyfile(real, tmp)
    os.replace(tmp, target)


def materialize(snapshot: Path, files: list[Path], target: Path) -> Path:
    """Place files (paths under snapshot) at the same relative paths under target."""
    for path in files:
        _place(path, target / path.relative_to(snapshot))
    return target


def prepare_model_dir(model: str, quantization: str | None) -> Path | None:
    """Return a directory to load the model from, or None to load it as usual.

    Downloads the model first if it is not cached, exactly as onnx-asr's own
    load_model would.
    """
    from onnx_asr.loader import create_asr_resolver

    resolved = create_asr_resolver(model).resolve_model(quantization=quantization)
    files = model_files(resolved)
    if not needs_materializing(files):
        return None
    # Paths are as onnx-asr found them under the snapshot (still symlinks), so
    # their common directory is the snapshot root; keep the layout under it.
    snapshot = Path(os.path.commonpath([path.parent for path in files]))
    if snapshot.parent.name != "snapshots":
        return None
    # The repo's config.json/config.yaml tell onnx-asr the model type for
    # repo-id models; onnx-asr only reports config.json among the files.
    for name in ("config.json", "config.yaml"):
        if (config := snapshot / name).is_file() and config not in files:
            files.append(config)
    target = snapshot.parent.parent / MATERIALIZED_DIR_NAME / snapshot.name
    logger.info("Model external data escapes its cache directory; loading from %s", target)
    return materialize(snapshot, files, target)
