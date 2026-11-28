import numpy as np
import pytest

from oosmerge.align import TrackAnalysis, align_tracks, estimate_drift, estimate_pair, xcorr
from synth import mic, note_times, performance, render_notes, stretch

SR = 16000


def analysis(name, x, sr=SR):
    return TrackAnalysis.from_audio(name, x[:, None], sr)


def test_xcorr_lag_convention():
    rng = np.random.default_rng(1)
    p = rng.standard_normal(1000)
    c = p[137:637]          # child starts 137 samples into parent
    lags, corr = xcorr(p, c)
    assert lags[np.argmax(corr)] == 137
    lags, corr = xcorr(c, p)
    assert lags[np.argmax(corr)] == -137


@pytest.mark.parametrize("method", ["onset", "waveform", "auto"])
@pytest.mark.parametrize("offset", [2.5, -3.25])
def test_pair_offset(method, offset):
    perf = performance(45, SR, seed=3)
    if offset > 0:   # child starts `offset` seconds into the parent
        p, c = perf[:35 * SR], perf[int(offset * SR):]
    else:            # child started recording earlier than the parent
        p, c = perf[int(-offset * SR):], perf[: 35 * SR]
    p = mic(p, SR, seed=10)
    c = mic(c, SR, seed=11, gain=0.3, cutoff=2000)
    est = estimate_pair(analysis("p", p), analysis("c", c), method)
    assert est.confidence > 6
    assert est.offset == pytest.approx(offset, abs=0.001)


def test_different_instruments_same_rhythm():
    """A percussion take and a tonal take that share onsets (different parts of one song)."""
    times = note_times(40, seed=7)
    drums = render_notes(times, 40, SR, seed=7, timbre="click")
    keys = render_notes(times, 40, SR, seed=8, timbre="tone")
    shift = 1.73
    c = keys[int(shift * SR):]
    est = estimate_pair(analysis("drums", drums), analysis("keys", c), "onset")
    assert est.confidence > 6
    assert est.offset == pytest.approx(shift, abs=0.012)


def test_max_offset_constrains_search():
    perf = performance(40, SR, seed=4)
    p, c = perf, perf[int(5 * SR):]
    est = estimate_pair(analysis("p", p), analysis("c", c), "onset", max_offset=2.0)
    assert abs(est.offset) <= 2.0 + 1e-6


def test_drift_estimation():
    ppm = 150.0
    perf = performance(150, SR, seed=5)
    p = mic(perf, SR, seed=1)
    c = mic(stretch(perf[int(4 * SR):], 1 / (1 + ppm * 1e-6)), SR, seed=2, gain=0.4)
    # parent time = 4 + (1 + ppm) * child time
    pa, ca = analysis("p", p), analysis("c", c)
    est = estimate_drift(pa, ca, estimate_pair(pa, ca, "waveform"))
    assert (est.rate - 1) * 1e6 == pytest.approx(ppm, abs=10)
    assert est.offset == pytest.approx(4.0, abs=0.002)


def test_no_false_drift():
    perf = performance(120, SR, seed=6)
    p, c = mic(perf, SR, seed=1), mic(perf[3 * SR:], SR, seed=2)
    pa, ca = analysis("p", p), analysis("c", c)
    est = estimate_drift(pa, ca, estimate_pair(pa, ca))
    assert abs(est.rate - 1) * 1e6 < 3


def test_chain_through_non_overlapping_reference():
    """C never overlaps A; it must be placed via B."""
    perf = performance(62, SR, seed=9)
    a = mic(perf[: 22 * SR], SR, seed=1)
    b = mic(perf[18 * SR: 42 * SR], SR, seed=2)
    c = mic(perf[38 * SR:], SR, seed=3)
    tracks = [analysis("a", a), analysis("b", b), analysis("c", c)]
    pl = align_tracks(tracks, reference=0, drift=False)
    assert pl[0].offset == 0
    assert pl[1].offset == pytest.approx(18, abs=0.002)
    assert pl[2].offset == pytest.approx(38, abs=0.004)
    assert pl[2].parent == 1


def test_reference_choice():
    perf = performance(40, SR, seed=2)
    a, b = perf[: 30 * SR], perf[6 * SR:]
    pl = align_tracks([analysis("a", a), analysis("b", b)], reference=1, drift=False)
    assert pl[1].offset == 0
    assert pl[0].offset == pytest.approx(-6, abs=0.002)
