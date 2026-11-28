"""Synthetic 'music' for tests: random notes with irregular rhythm."""

import numpy as np
from scipy.signal import butter, lfilter


def note_times(duration, seed, mean_gap=0.22):
    rng = np.random.default_rng(seed)
    t, out = 0.1, []
    while t < duration - 0.3:
        out.append(t)
        t += rng.uniform(0.4, 1.6) * mean_gap
    return np.array(out)


def render_notes(times, duration, sr, seed, timbre="tone"):
    rng = np.random.default_rng(seed + 1000)
    n = int(duration * sr)
    x = np.zeros(n, dtype=np.float64)
    for t0 in times:
        i0 = int(t0 * sr)
        length = int(0.35 * sr)
        tt = np.arange(length) / sr
        if timbre == "tone":
            f = 110 * 2 ** (rng.integers(0, 24) / 12)
            env = np.exp(-tt * 8) * (1 - np.exp(-tt * 400))
            s = sum(np.sin(2 * np.pi * f * h * tt) / h for h in (1, 2, 3, 4))
        else:  # "click": noisy percussive hit
            env = np.exp(-tt * 40)
            s = rng.standard_normal(length)
        seg = (env * s)[: max(0, n - i0)]
        x[i0: i0 + len(seg)] += seg
    return (0.3 * x / (np.abs(x).max() + 1e-9)).astype(np.float32)


def performance(duration=40.0, sr=16000, seed=0):
    """A 'live performance' signal."""
    return render_notes(note_times(duration, seed), duration, sr, seed)


def mic(x, sr, seed, gain=0.6, noise=0.01, cutoff=3000.0):
    """Simulate a different recording device: EQ, gain, room-ish echo, noise."""
    rng = np.random.default_rng(seed)
    b, a = butter(2, cutoff / (sr / 2))
    y = lfilter(b, a, x)
    d = int(0.023 * sr)
    y[d:] += 0.3 * y[:-d]
    y = gain * y + noise * rng.standard_normal(len(y))
    return y.astype(np.float32)


def stretch(x, ratio):
    """Resample by ``ratio`` (clock drift): output length ~ len(x)*ratio."""
    n = int(len(x) * ratio)
    pos = np.arange(n) / ratio
    return np.interp(pos, np.arange(len(x)), x).astype(np.float32)
