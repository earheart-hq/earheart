"""Decode long audio in pieces cut at pauses.

Parakeet drops a growing share of the words when one decode holds many
sentences: measured with the app's shipped model it kept 0.839 of the words
over 124.5 s and 0.449 over 310.9 s (docs/long-recordings.md in the Earheart
repo). Its encoder memory also grows with the square of the length. So audio
longer than MAX_CHUNK_SEC is cut in the middle of the pauses between
utterances, never into pieces longer than MAX_CHUNK_SEC, and the pieces are
decoded one after another and joined with a space.

This is a port of the app's built-in policy (main/util/split-silence.js and
main/chunked-decode.js) without the parts that only matter there: the live
preview, worker retries, noise absorption and pause squeezing. Short audio is
still decoded in one pass, exactly as before.

Memory stays bounded for the longest admitted upload (about 70 minutes): the
energy scan keeps one float64 per 5 ms hop, and pieces are views of the
decoded waveform, not copies.
"""

from __future__ import annotations

from dataclasses import dataclass
from itertools import pairwise
from typing import Any

import numpy as np

# Longest piece one decode receives (the app's MAX_DECODE_SECONDS).
MAX_CHUNK_SEC = 20
# The app's silence level (renderer/overlay.js QUIET_RMS), scored with a 50 ms
# RMS window sliding by 5 ms.
QUIET_RMS = 0.012
WINDOW_SEC = 0.05
HOP_SEC = 0.005
# Shortest pause that is a cut.
MIN_PAUSE_SEC = 0.2
# A stretch with less speech than this is a fragment and joins its nearest
# neighbour instead of being decoded alone with no context.
MIN_UTTERANCE_SEC = 2
# Speech that runs past the cap without a pause is cut at the end of the
# quietest CAP_WINDOW_SEC window in the LOOKBACK_SEC before the ceiling
# (renderer/chunk-boundary.js), so the cut is unlikely to split a word.
LOOKBACK_SEC = 10
CAP_WINDOW_SEC = 0.3
CAP_HOP_SEC = 0.05
# Hops whose energy is computed per slice, to keep the scan's scratch small.
_SCAN_SLICE_HOPS = 1 << 16


def _hop_energies(samples: np.ndarray, hop: int) -> np.ndarray:
    """Sum of squares of every whole hop, computed a bounded slice at a time."""
    count = samples.shape[0] // hop
    energies = np.empty(count, dtype=np.float64)
    for first in range(0, count, _SCAN_SLICE_HOPS):
        last = min(count, first + _SCAN_SLICE_HOPS)
        block = samples[first * hop : last * hop].astype(np.float64).reshape(-1, hop)
        energies[first:last] = np.einsum("ij,ij->i", block, block)
    return energies


def _pauses(samples: np.ndarray, rate: int) -> list[tuple[int, int]]:
    """[from, to) of every quiet run with sound on both sides long enough to cut at."""
    hop = max(1, round(HOP_SEC * rate))
    hops_per_window = max(1, round(WINDOW_SEC * rate / hop))
    win = hops_per_window * hop
    energies = _hop_energies(samples, hop)
    if energies.shape[0] < hops_per_window:
        return []
    cumulative = np.concatenate(([0.0], np.cumsum(energies)))
    window_energy = cumulative[hops_per_window:] - cumulative[:-hops_per_window]
    quiet = window_energy < QUIET_RMS * QUIET_RMS * win
    # Run boundaries: indices where quiet flips.
    flips = np.flatnonzero(np.diff(quiet)) + 1
    min_span = MIN_PAUSE_SEC * rate - hop
    spans = []
    # A quiet run touching either end of the buffer separates nothing.
    for start, end in pairwise(flips):
        if quiet[start]:
            span = (int(start) * hop, (int(end) - 1) * hop + win)
            if span[1] - span[0] >= min_span:
                spans.append(span)
    return spans


@dataclass
class _Group:
    start: int
    end: int
    speech: int
    pause_after: int
    stuck: bool = False


def _merged_edges(
    pauses: list[tuple[int, int]], length: int, max_len: int, min_speech: int
) -> list[int]:
    """Chunk edges after short stretches of speech have joined a neighbour."""
    groups = []
    edge = speech_from = 0
    # The final stretch ends at the buffer's end, with no trailing pause.
    for a, b in [*pauses, (length, length)]:
        midpoint = (a + b) // 2
        groups.append(_Group(edge, midpoint, max(0, a - speech_from), b - a))
        edge, speech_from = midpoint, b

    while True:
        candidates = [
            (g.speech, i) for i, g in enumerate(groups) if g.speech < min_speech and not g.stuck
        ]
        if not candidates:
            return [0, *(g.end for g in groups)]
        _, i = min(candidates)
        # Compare the two adjacent pairs by pause length, preferring left on ties.
        choices = [
            (groups[j].pause_after, j)
            for j in (i - 1, i)
            if 0 <= j < len(groups) - 1 and groups[j + 1].end - groups[j].start <= max_len
        ]
        if not choices:
            groups[i].stuck = True
            continue
        _, left = min(choices)
        first, last = groups[left : left + 2]
        merged = _Group(first.start, last.end, first.speech + last.speech, last.pause_after)
        groups[left : left + 2] = [merged]


def _quietest_end(region: np.ndarray, window: int, hop: int) -> int:
    """Offset just past the quietest window of `region`; ties go to the latest."""
    if region.shape[0] < window:
        return region.shape[0]
    squares = region.astype(np.float64) ** 2
    cumulative = np.concatenate(([0.0], np.cumsum(squares)))
    starts = np.arange(0, region.shape[0] - window + 1, hop)
    sums = cumulative[starts + window] - cumulative[starts]
    best = sums.min()
    latest = np.flatnonzero(sums <= best + best * 1e-9)[-1]
    return int(starts[latest]) + window


def _cap_cuts(samples: np.ndarray, start: int, end: int, rate: int, max_len: int) -> list[int]:
    cuts = []
    lookback = round(LOOKBACK_SEC * rate)
    window = max(1, round(CAP_WINDOW_SEC * rate))
    hop = max(1, round(CAP_HOP_SEC * rate))
    while end - start > max_len:
        ceiling = start + max_len
        search_from = max(start, ceiling - lookback)
        cut = search_from + _quietest_end(samples[search_from:ceiling], window, hop)
        if cut <= start:
            cut = ceiling
        cuts.append(cut)
        start = cut
    return cuts


def chunk_spans(samples: np.ndarray, rate: int) -> list[tuple[int, int]]:
    """Contiguous [start, end) pieces covering `samples`, each at most MAX_CHUNK_SEC.

    Audio that already fits is one piece. Otherwise every pause of at least
    MIN_PAUSE_SEC is a cut (at its middle), except where that would leave a
    fragment with less than MIN_UTTERANCE_SEC of speech; speech running past
    the cap is cut at the quietest moment before it.
    """
    length = samples.shape[0]
    max_len = int(MAX_CHUNK_SEC * rate)
    if length <= max_len:
        return [(0, length)]
    edges = _merged_edges(_pauses(samples, rate), length, max_len, int(MIN_UTTERANCE_SEC * rate))
    bounds = [0]
    for start, end in pairwise(edges):
        bounds.extend(_cap_cuts(samples, start, end, rate, max_len))
        bounds.append(end)
    return list(pairwise(bounds))


def transcribe(model: Any, samples: np.ndarray, rate: int, kwargs: dict[str, Any]) -> str:
    """Recognize `samples` piece by piece and join the non-empty texts in order."""
    spans = chunk_spans(samples, rate)
    if len(spans) == 1:
        return (model.recognize(samples, sample_rate=rate, **kwargs) or "").strip()
    texts = []
    for start, end in spans:
        text = (model.recognize(samples[start:end], sample_rate=rate, **kwargs) or "").strip()
        if text:
            texts.append(text)
    return " ".join(texts)
