"""Long audio is decoded in pieces cut at pauses, like the app's built-in engine."""

import numpy as np
import pytest

from earheart_stt import chunking

RATE = 16000


def tone(seconds, amplitude=0.3, freq=220.0):
    t = np.arange(int(seconds * RATE), dtype=np.float32) / RATE
    return (amplitude * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def silence(seconds):
    return np.zeros(int(seconds * RATE), dtype=np.float32)


def speech_with_pauses(bursts, burst_sec, pause_sec):
    parts = []
    for i in range(bursts):
        if i:
            parts.append(silence(pause_sec))
        parts.append(tone(burst_sec))
    return np.concatenate(parts)


def assert_contiguous(spans, length):
    assert spans[0][0] == 0
    assert spans[-1][1] == length
    for (_, end), (start, _) in zip(spans, spans[1:], strict=False):
        assert end == start


def test_short_audio_is_one_span():
    audio = speech_with_pauses(4, 3, 0.5)  # 13.5 s, several pauses
    assert chunking.chunk_spans(audio, RATE) == [(0, audio.shape[0])]


def test_long_audio_is_cut_in_the_middle_of_pauses():
    # 12 sentences of 4 s separated by 0.6 s pauses: 54.6 s.
    audio = speech_with_pauses(12, 4, 0.6)
    spans = chunking.chunk_spans(audio, RATE)
    assert len(spans) == 12
    assert_contiguous(spans, audio.shape[0])
    for start, end in spans:
        assert end - start <= chunking.MAX_CHUNK_SEC * RATE
    # Every cut lands inside a pause, never in speech.
    for _, cut in spans[:-1]:
        assert np.all(audio[cut - 800 : cut + 800] == 0)


def test_fragments_join_a_neighbour():
    # A 0.5 s fragment between pauses rides with a neighbour instead of being
    # decoded alone with no context.
    audio = np.concatenate(
        [tone(10), silence(0.5), tone(0.5), silence(0.5), tone(10), silence(0.5), tone(10)]
    )
    spans = chunking.chunk_spans(audio, RATE)
    assert_contiguous(spans, audio.shape[0])
    for start, end in spans:
        assert end - start >= 2 * RATE
        assert end - start <= chunking.MAX_CHUNK_SEC * RATE
    assert len(spans) == 3


@pytest.mark.parametrize(
    ("length", "pauses", "cuts"),
    [
        (22, [(8, 10), (11, 13)], [12]),  # Equal pauses favour the left neighbour.
        (33, [(18, 20), (21, 25)], [19]),  # Only the right neighbour fits.
        (41, [(18, 20), (21, 23)], [19, 22]),  # Neither fits.
    ],
)
def test_fragment_merges_respect_ties_and_cap(length, pauses, cuts):
    # One sample per second gives exact pause edges around a 1 s fragment.
    samples = np.ones(length)
    for start, end in pauses:
        samples[start:end] = 0
    spans = chunking.chunk_spans(samples, 1)
    assert_contiguous(spans, length)
    assert [end for _, end in spans[:-1]] == cuts


def test_speech_without_pauses_is_capped():
    audio = tone(65)
    spans = chunking.chunk_spans(audio, RATE)
    assert len(spans) >= 4
    assert_contiguous(spans, audio.shape[0])
    for start, end in spans:
        assert 0 < end - start <= chunking.MAX_CHUNK_SEC * RATE


def test_cap_cut_prefers_the_quietest_moment():
    # 30 s of speech with no pause long enough to cut at, but a 0.15 s dip
    # well inside the lookback: the forced cut goes to the end of the quietest
    # 0.3 s window (the one holding the dip), not to the 20 s ceiling.
    audio = np.concatenate([tone(14), silence(0.15), tone(16)])
    spans = chunking.chunk_spans(audio, RATE)
    assert len(spans) == 2
    cut = spans[0][1]
    assert int(14.15 * RATE) <= cut <= int(14.3 * RATE)


def test_quiet_recording_is_still_capped():
    # Everything under the silence level: no pauses exist, the cap still holds.
    audio = tone(50, amplitude=0.001)
    spans = chunking.chunk_spans(audio, RATE)
    assert_contiguous(spans, audio.shape[0])
    assert all(end - start <= chunking.MAX_CHUNK_SEC * RATE for start, end in spans)


class FakeModel:
    def __init__(self, texts=None):
        self.calls = []
        self.texts = texts

    def recognize(self, waveform, *, sample_rate, **kwargs):
        self.calls.append((waveform, sample_rate, kwargs))
        if self.texts is not None:
            return self.texts[len(self.calls) - 1]
        return f" piece{len(self.calls)} "


def test_transcribe_short_audio_is_single_pass():
    model = FakeModel()
    audio = tone(5)
    assert chunking.transcribe(model, audio, RATE, {"language": "en"}) == "piece1"
    assert len(model.calls) == 1
    waveform, rate, kwargs = model.calls[0]
    assert waveform is audio
    assert rate == RATE
    assert kwargs == {"language": "en"}


def test_transcribe_long_audio_decodes_pieces_in_order():
    model = FakeModel()
    audio = speech_with_pauses(12, 4, 0.6)
    text = chunking.transcribe(model, audio, RATE, {})
    assert text == " ".join(f"piece{i}" for i in range(1, 13))
    assert sum(call[0].shape[0] for call in model.calls) == audio.shape[0]
    # Pieces are views of the decoded audio, not copies.
    assert all(np.shares_memory(call[0], audio) for call in model.calls)


def test_transcribe_skips_empty_pieces_in_the_join():
    texts = ["One.", "", None, "  ", "Two."] + ["Three."] * 7
    model = FakeModel(texts)
    audio = speech_with_pauses(12, 4, 0.6)
    assert chunking.transcribe(model, audio, RATE, {}) == "One. Two. " + " ".join(["Three."] * 7)


def test_transcribe_propagates_model_errors():
    class Boom:
        def recognize(self, waveform, **kwargs):
            raise KeyError("<|xx|>")

    with pytest.raises(KeyError):
        chunking.transcribe(Boom(), speech_with_pauses(12, 4, 0.6), RATE, {})
