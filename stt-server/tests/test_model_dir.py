"""prepare_model_dir against fake Hugging Face cache layouts (no real model).

ONNX Runtime 1.30 rejects external data whose real path is outside the
directory the `.onnx` file resolves into. huggingface_hub's shared blob store
puts each file in its own shard directory, two symlink hops from the snapshot.
"""

import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from earheart_stt import model_dir, server

REVISION = "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce"
CONTENTS = {
    "config.json": b'{"model_type": "nemo-conformer-tdt"}',
    "vocab.txt": b"a 0\n",
    "encoder-model.onnx": b"onnx graph",
    "encoder-model.onnx.data": b"weights" * 100,
    "decoder_joint-model.onnx": b"decoder graph",
}


def build_cache(hub: Path, *, shared_store: bool) -> Path:
    """A cached repo snapshot; returns the snapshot directory.

    With shared_store, every file goes through huggingface_hub's two-hop
    layout: snapshots/<rev>/<name> -> ../../blobs/<etag> ->
    ../../blobs/<2 hex>/<xet hash>. Without, the classic one-hop layout.
    """
    repo = hub / "models--istupakov--parakeet-tdt-0.6b-v3-onnx"
    snapshot = repo / "snapshots" / REVISION
    snapshot.mkdir(parents=True)
    (repo / "blobs").mkdir()
    for i, (name, data) in enumerate(CONTENTS.items()):
        etag = f"{i:02x}" * 32
        if shared_store:
            xet = f"{i + 0xA0:02x}" + "e" * 62
            store = hub / "blobs" / xet[:2] / xet
            store.parent.mkdir(parents=True)
            store.write_bytes(data)
            os.symlink(f"../../blobs/{xet[:2]}/{xet}", repo / "blobs" / etag)
        else:
            (repo / "blobs" / etag).write_bytes(data)
        os.symlink(f"../../blobs/{etag}", snapshot / name)
    return snapshot


def resolver_for(snapshot: Path, quantization_seen: list):
    """A create_asr_resolver stand-in answering like onnx-asr's for this snapshot."""

    def resolve_model(*, quantization=None):
        quantization_seen.append(quantization)
        names = {
            "config": "config.json",
            "vocab": "vocab.txt",
            "encoder": "encoder-model.onnx",
            "decoder_joint": "decoder_joint-model.onnx",
        }
        return {key: snapshot / name for key, name in names.items()}

    return lambda model: SimpleNamespace(resolve_model=resolve_model)


@pytest.fixture
def fake_resolver(monkeypatch):
    def install(snapshot: Path) -> list:
        seen: list = []
        loader = SimpleNamespace(create_asr_resolver=resolver_for(snapshot, seen))
        monkeypatch.setitem(sys.modules, "onnx_asr.loader", loader)
        return seen

    return install


def assert_self_contained(directory: Path) -> None:
    """Every file resolves inside directory, as ONNX Runtime requires."""
    real_dir = Path(os.path.realpath(directory))
    for name, data in CONTENTS.items():
        path = directory / name
        assert Path(os.path.realpath(path)).parent == real_dir, name
        assert path.read_bytes() == data
    encoder = directory / "encoder-model.onnx"
    assert not model_dir.escapes_model_dir(encoder, directory / "encoder-model.onnx.data")


def test_shared_blob_store_layout_escapes(tmp_path):
    snapshot = build_cache(tmp_path / "hub", shared_store=True)
    encoder = snapshot / "encoder-model.onnx"
    # The bug itself: the data file resolves into another shard directory.
    assert model_dir.escapes_model_dir(encoder, snapshot / "encoder-model.onnx.data")


def test_shared_blob_store_is_materialized_with_hard_links(tmp_path, fake_resolver):
    hub = tmp_path / "hub"
    snapshot = build_cache(hub, shared_store=True)
    seen = fake_resolver(snapshot)

    directory = model_dir.prepare_model_dir("nemo-parakeet-tdt-0.6b-v3", None)

    assert seen == [None]
    assert directory == snapshot.parent.parent / "earheart-stt" / REVISION
    assert_self_contained(directory)
    # Hard links: no second copy of the weights.
    data = directory / "encoder-model.onnx.data"
    assert os.path.samefile(data, os.path.realpath(snapshot / "encoder-model.onnx.data"))
    assert not any(p.name.endswith(".tmp") for p in directory.iterdir())
    # A second start reuses the directory as it is.
    assert model_dir.prepare_model_dir("nemo-parakeet-tdt-0.6b-v3", None) == directory


def test_copies_when_hard_links_fail(tmp_path, fake_resolver, monkeypatch):
    snapshot = build_cache(tmp_path / "hub", shared_store=True)
    fake_resolver(snapshot)

    def no_link(src, dst):
        raise OSError(18, "Invalid cross-device link")

    monkeypatch.setattr(os, "link", no_link)

    directory = model_dir.prepare_model_dir("nemo-parakeet-tdt-0.6b-v3", None)

    assert_self_contained(directory)
    assert not (directory / "encoder-model.onnx.data").is_symlink()


def test_classic_layout_loads_from_the_cache(tmp_path, fake_resolver):
    snapshot = build_cache(tmp_path / "hub", shared_store=False)
    fake_resolver(snapshot)

    assert model_dir.prepare_model_dir("nemo-parakeet-tdt-0.6b-v3", None) is None
    assert not (snapshot.parent.parent / "earheart-stt").exists()


def test_load_asr_model_passes_the_materialized_path(tmp_path, fake_resolver, monkeypatch):
    snapshot = build_cache(tmp_path / "hub", shared_store=True)
    seen = fake_resolver(snapshot)
    calls = {}

    def load_model(*args, **kwargs):
        calls["args"] = args
        calls["kwargs"] = kwargs
        return object()

    monkeypatch.setitem(sys.modules, "onnx_asr", SimpleNamespace(load_model=load_model))

    server.load_asr_model(server.ServerConfig(quantization="int8"))

    directory = snapshot.parent.parent / "earheart-stt" / REVISION
    assert seen == ["int8"]
    assert calls["args"] == ("nemo-parakeet-tdt-0.6b-v3", str(directory))
    assert calls["kwargs"] == {"quantization": "int8", "providers": ["CPUExecutionProvider"]}
    assert_self_contained(directory)
