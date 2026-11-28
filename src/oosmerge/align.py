"""Offset and clock-drift estimation between recordings.

Conventions
-----------
Every track ``j`` gets a linear mapping from its own time axis to the
reference time axis::

    t_ref = a_j + b_j * t_j

``a_j`` is where the track's first sample lands on the reference timeline
(seconds, may be negative) and ``b_j`` is the clock-rate ratio (1.0 = no
drift; ``(b_j - 1) * 1e6`` is the drift in ppm).

For a pair (parent ``p``, child ``c``) the same form is used with the parent
in place of the reference: ``t_p = a + b * t_c``.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from scipy.fft import irfft, next_fast_len, rfft
from scipy.signal import resample_poly

from .audio import to_mono

ANALYSIS_SR = 16000
ENV_HOP_S = 0.01
MIN_CONFIDENCE = 6.0


# --------------------------------------------------------------------------
# correlation primitives
# --------------------------------------------------------------------------

def xcorr(a: np.ndarray, b: np.ndarray, phat: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Full cross-correlation ``c[lag] = sum_n a[n + lag] * b[n]``.

    Returns ``(lags, c)``. With ``phat=True`` the generalised cross-correlation
    with phase transform (GCC-PHAT) is computed instead, which gives a much
    sharper peak for recordings of the same acoustic event made with
    different microphones / rooms.
    """
    n = next_fast_len(len(a) + len(b) - 1, real=True)
    spec = rfft(a, n) * np.conj(rfft(b, n))
    if phat:
        mag = np.abs(spec)
        spec = spec / (mag + 1e-3 * (mag.max() + 1e-20))
    c = irfft(spec, n)
    neg = len(b) - 1
    c = np.concatenate([c[n - neg:], c[: len(a)]]) if neg else c[: len(a)]
    lags = np.arange(-neg, len(a))
    return lags, c


def _parabolic(c: np.ndarray, i: int) -> float:
    if 0 < i < len(c) - 1:
        y0, y1, y2 = c[i - 1], c[i], c[i + 1]
        denom = y0 - 2 * y1 + y2
        if denom != 0:
            return float(np.clip(0.5 * (y0 - y2) / denom, -0.5, 0.5))
    return 0.0


def _peak(c: np.ndarray, exclusion: int) -> tuple[int, float, float]:
    """Return (index, sub-sample correction, peak-to-sidelobe ratio)."""
    i = int(np.argmax(c))
    mask = np.ones(len(c), dtype=bool)
    mask[max(0, i - exclusion): i + exclusion + 1] = False
    side = c[mask]
    if side.size < 2:
        return i, _parabolic(c, i), 0.0
    std = float(side.std())
    psr = float((c[i] - side.mean()) / std) if std > 0 else float("inf")
    return i, _parabolic(c, i), psr


# --------------------------------------------------------------------------
# per-track analysis features
# --------------------------------------------------------------------------

def _band_matrix(n_bins: int, sr: int, n_fft: int, n_bands: int = 40) -> np.ndarray:
    freqs = np.arange(n_bins) * sr / n_fft
    edges = np.geomspace(60.0, sr / 2, n_bands + 1)
    m = np.zeros((n_bins, n_bands), dtype=np.float32)
    for k in range(n_bands):
        sel = (freqs >= edges[k]) & (freqs < edges[k + 1])
        if not sel.any():  # very narrow low bands: take nearest bin
            sel = np.zeros(n_bins, dtype=bool)
            sel[int(np.argmin(np.abs(freqs - edges[k])))] = True
        m[sel, k] = 1.0
    return m


def onset_envelope(x: np.ndarray, sr: int, hop_s: float = ENV_HOP_S, n_fft: int = 1024) -> np.ndarray:
    """Spectral-flux onset strength envelope, zero-mean / unit-variance.

    This is largely independent of timbre, level and microphone, so it lets
    us align e.g. a drum take against a guitar take of the same song.
    """
    hop = int(round(sr * hop_s))
    rms = float(np.sqrt(np.mean(x.astype(np.float64) ** 2))) + 1e-12
    x = x / rms
    if len(x) < n_fft:
        x = np.pad(x, (0, n_fft - len(x)))
    n_frames = 1 + (len(x) - n_fft) // hop
    window = np.hanning(n_fft).astype(np.float32)
    bands = _band_matrix(n_fft // 2 + 1, sr, n_fft)
    out = np.empty((n_frames, bands.shape[1]), dtype=np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(x, n_fft)[::hop]
    block = 4096
    for s in range(0, n_frames, block):
        mag = np.abs(rfft(frames[s: s + block] * window, axis=1)).astype(np.float32)
        out[s: s + block] = mag @ bands
    logb = np.log1p(10.0 * out)
    flux = np.maximum(np.diff(logb, axis=0, prepend=logb[:1]), 0.0).sum(axis=1)
    # remove slow trends (~0.5 s moving average) and standardise
    k = max(1, int(round(0.5 / hop_s)))
    trend = np.convolve(flux, np.ones(k) / k, mode="same")
    env = flux - trend
    std = env.std()
    return (env / std if std > 0 else env).astype(np.float32)


@dataclass
class TrackAnalysis:
    """Lightweight per-track signals used only for alignment."""

    name: str
    mono: np.ndarray            # mono, ANALYSIS_SR
    sr: int = ANALYSIS_SR
    _env: np.ndarray | None = field(default=None, repr=False)
    _low: np.ndarray | None = field(default=None, repr=False)

    @classmethod
    def from_audio(cls, name: str, data: np.ndarray, sr: int) -> "TrackAnalysis":
        from .audio import resample
        mono = resample(to_mono(data).astype(np.float32), sr, ANALYSIS_SR)
        return cls(name=name, mono=np.ascontiguousarray(mono, dtype=np.float32))

    @property
    def duration(self) -> float:
        return len(self.mono) / self.sr

    @property
    def envelope(self) -> np.ndarray:
        if self._env is None:
            self._env = onset_envelope(self.mono, self.sr)
        return self._env

    @property
    def low(self) -> np.ndarray:
        """Signal at half the analysis rate, for whole-file waveform search."""
        if self._low is None:
            self._low = resample_poly(self.mono, 1, 2).astype(np.float32)
        return self._low


# --------------------------------------------------------------------------
# pairwise estimation
# --------------------------------------------------------------------------

@dataclass
class PairEstimate:
    offset: float          # a: child t=0 on parent timeline (s)
    rate: float = 1.0      # b
    confidence: float = 0.0
    method: str = ""
    drift_windows: int = 0

    def inverse(self) -> "PairEstimate":
        return PairEstimate(-self.offset / self.rate, 1.0 / self.rate,
                            self.confidence, self.method, self.drift_windows)


def _restrict(lags: np.ndarray, c: np.ndarray, lo: float, hi: float) -> tuple[np.ndarray, np.ndarray]:
    sel = (lags >= lo) & (lags <= hi)
    return lags[sel], c[sel]


def coarse_onset(p: TrackAnalysis, c: TrackAnalysis, max_offset: float | None) -> PairEstimate:
    lags, corr = xcorr(p.envelope, c.envelope)
    if max_offset is not None:
        m = max_offset / ENV_HOP_S
        lags, corr = _restrict(lags, corr, -m, m)
    i, frac, psr = _peak(corr, exclusion=int(round(0.1 / ENV_HOP_S)))
    return PairEstimate((lags[i] + frac) * ENV_HOP_S, 1.0, psr, "onset")


def coarse_waveform(p: TrackAnalysis, c: TrackAnalysis, max_offset: float | None) -> PairEstimate:
    sr = p.sr / 2
    lags, corr = xcorr(p.low, c.low, phat=True)
    if max_offset is not None:
        lags, corr = _restrict(lags, corr, -max_offset * sr, max_offset * sr)
    i, frac, psr = _peak(corr, exclusion=int(0.005 * sr))
    return PairEstimate((lags[i] + frac) / sr, 1.0, psr, "waveform")


def local_offset(p: np.ndarray, c: np.ndarray, sr: int, center_c: float, guess: float,
                 win_s: float, search_s: float) -> tuple[float, float] | None:
    """Measure the parent-minus-child offset around child time ``center_c``.

    Searches ``guess +- search_s`` using GCC-PHAT on a ``win_s`` window.
    Returns ``(offset, psr)`` or ``None`` if the window falls off either file.
    """
    half = int(win_s * sr / 2)
    c0 = int(round(center_c * sr)) - half
    c1 = c0 + 2 * half
    if c0 < 0 or c1 > len(c):
        return None
    s = int(np.ceil(search_s * sr))
    g = int(round(guess * sr))
    p0, p1 = c0 + g - s, c1 + g + s
    if p0 < 0 or p1 > len(p):
        return None
    cs, ps = c[c0:c1], p[p0:p1]
    if not np.any(cs) or not np.any(ps):
        return None
    lags, corr = xcorr(ps, cs, phat=True)
    lags, corr = _restrict(lags, corr, 0, 2 * s)
    i, frac, psr = _peak(corr, exclusion=max(2, int(0.002 * sr)))
    return ((p0 + lags[i] + frac) - c0) / sr, psr


def _overlap_child(p_dur: float, c_dur: float, offset: float) -> tuple[float, float]:
    """Overlap region in child time for ``t_p = offset + t_c``."""
    return max(0.0, -offset), min(c_dur, p_dur - offset)


def refine(p: TrackAnalysis, c: TrackAnalysis, est: PairEstimate,
           search_s: float = 0.05, seg_s: float = 30.0) -> PairEstimate:
    """Sharpen a coarse estimate to sub-millisecond precision."""
    # child-time range whose matching parent window (+- search) stays in bounds
    margin = search_s + 0.01
    lo_c = max(0.0, margin - est.offset)
    hi_c = min(c.duration, p.duration - est.offset - margin)
    span = hi_c - lo_c
    if span < 1.0:
        return est
    win = min(seg_s, span - 0.01)
    res = local_offset(p.mono, c.mono, p.sr, lo_c + span / 2, est.offset, win, search_s)
    if res is None:
        return est
    off, psr = res
    if psr < MIN_CONFIDENCE:
        return est
    conf = max(est.confidence, psr) if est.confidence >= MIN_CONFIDENCE else est.confidence
    return PairEstimate(off, 1.0, conf, est.method + "+refine")


def estimate_drift(p: TrackAnalysis, c: TrackAnalysis, est: PairEstimate,
                   win_s: float = 8.0, max_windows: int = 24,
                   min_span_s: float = 20.0, max_ppm: float = 2000.0) -> PairEstimate:
    """Estimate linear clock drift by measuring local offsets across the overlap."""
    lo, hi = _overlap_child(p.duration, c.duration, est.offset)
    span = hi - lo
    if span < min_span_s:
        return est
    search = max(0.25, 4e-4 * span)
    edge = win_s / 2 + search + 0.01
    centers = np.linspace(lo + edge, hi - edge, max(3, min(max_windows, int(span / (win_s * 1.5)))))
    ts, ds, ws = [], [], []
    for tc in centers:
        r = local_offset(p.mono, c.mono, p.sr, float(tc), est.offset, win_s, search)
        if r is not None and r[1] >= MIN_CONFIDENCE:
            ts.append(tc); ds.append(r[0]); ws.append(r[1])
    if len(ts) < 3:
        return est
    t, d, w = np.array(ts), np.array(ds), np.array(ws)
    keep = np.ones(len(t), dtype=bool)
    for _ in range(4):
        if keep.sum() < 3:
            return est
        A = np.stack([np.ones(keep.sum()), t[keep]], axis=1)
        sw = np.sqrt(w[keep])
        (a, s), *_ = np.linalg.lstsq(A * sw[:, None], d[keep] * sw, rcond=None)
        resid = np.abs(d - (a + s * t))
        mad = np.median(resid[keep]) * 1.4826
        new_keep = resid <= max(3 * mad, 0.0015)
        if np.array_equal(new_keep, keep):
            break
        keep = new_keep
    if keep.sum() < 3 or abs(s) * 1e6 > max_ppm:
        return est
    # ignore drift that never accumulates to a meaningful amount
    if abs(s) * span < 2.0 / p.sr:
        return PairEstimate(float(a + s * (lo + hi) / 2), 1.0, est.confidence, est.method, int(keep.sum()))
    return PairEstimate(float(a), float(1.0 + s), est.confidence, est.method + "+drift", int(keep.sum()))


def estimate_pair(p: TrackAnalysis, c: TrackAnalysis, method: str = "onset",
                  max_offset: float | None = None) -> PairEstimate:
    if method == "onset":
        est = coarse_onset(p, c, max_offset)
    elif method == "waveform":
        est = coarse_waveform(p, c, max_offset)
    elif method == "auto":
        a = coarse_onset(p, c, max_offset)
        b = coarse_waveform(p, c, max_offset)
        est = a if a.confidence >= b.confidence else b
    else:
        raise ValueError(f"unknown method {method!r}")
    return refine(p, c, est)


# --------------------------------------------------------------------------
# multi-track alignment
# --------------------------------------------------------------------------

@dataclass
class TrackPlacement:
    index: int
    offset: float = 0.0       # a_j on reference timeline
    rate: float = 1.0         # b_j
    parent: int | None = None
    confidence: float = float("inf")
    method: str = "reference"

    @property
    def drift_ppm(self) -> float:
        return (self.rate - 1.0) * 1e6

    @property
    def reliable(self) -> bool:
        return self.confidence >= MIN_CONFIDENCE


def align_tracks(tracks: list[TrackAnalysis], reference: int = 0, method: str = "onset",
                 max_offset: float | None = None, drift: bool = True,
                 progress=None) -> list[TrackPlacement]:
    """Place every track on the reference timeline.

    All pairs are compared, then a maximum-confidence spanning tree rooted at
    the reference decides which pair links each track. This means a track that
    never overlaps the reference can still be placed through one that does.
    """
    n = len(tracks)
    pairs: dict[tuple[int, int], PairEstimate] = {}
    total = n * (n - 1) // 2
    done = 0
    for i in range(n):
        for j in range(i + 1, n):
            est = estimate_pair(tracks[i], tracks[j], method, max_offset)
            pairs[(i, j)] = est
            pairs[(j, i)] = est.inverse()
            done += 1
            if progress:
                progress(f"compared {tracks[i].name} <-> {tracks[j].name} "
                         f"(offset {est.offset:+.3f}s, confidence {est.confidence:.1f})", done, total)

    placed = {reference: TrackPlacement(reference)}
    while len(placed) < n:
        best = None
        for i in placed:
            for j in range(n):
                if j in placed:
                    continue
                e = pairs[(i, j)]
                if best is None or e.confidence > best[2].confidence:
                    best = (i, j, e)
        i, j, e = best
        if drift:
            # always estimate in the (parent -> child) direction actually used
            e = estimate_drift(tracks[i], tracks[j], e)
        par = placed[i]
        placed[j] = TrackPlacement(
            index=j,
            offset=par.offset + par.rate * e.offset,
            rate=par.rate * e.rate,
            parent=i,
            confidence=min(e.confidence, par.confidence),
            method=e.method,
        )
    return [placed[k] for k in range(n)]
