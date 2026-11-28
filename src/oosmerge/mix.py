"""Place aligned tracks on a common timeline and mix them down."""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf

from .align import TrackPlacement
from .audio import output_subtype

MODES = ("mean", "sum", "fill")
BLOCK_S = 10.0


def loudness_db(x: np.ndarray, sr: int) -> float:
    """Crude gated loudness: mean power of 50 ms frames within 30 dB of the loudest."""
    mono = x.mean(axis=1) if x.ndim == 2 else x
    hop = max(1, int(0.05 * sr))
    n = len(mono) // hop
    if n == 0:
        return -120.0
    p = (mono[: n * hop].astype(np.float64).reshape(n, hop) ** 2).mean(axis=1)
    db = 10 * np.log10(p + 1e-12)
    gate = db > db.max() - 30
    return float(10 * np.log10(p[gate].mean() + 1e-12))


def _fade(x: np.ndarray, fade: float) -> np.ndarray:
    if fade <= 0:
        return (x >= 0).astype(np.float32)
    r = np.clip(x / fade, 0.0, 1.0)
    return (0.5 - 0.5 * np.cos(np.pi * r)).astype(np.float32) * (x >= 0)


@dataclass
class PlacedTrack:
    name: str
    data: np.ndarray          # (frames, ch) at the output rate
    placement: TrackPlacement
    gain: float = 1.0

    @property
    def start(self) -> float:
        return self.placement.offset

    def end(self, sr: int) -> float:
        return self.placement.offset + self.placement.rate * len(self.data) / sr


class Timeline:
    def __init__(self, tracks: list[PlacedTrack], sr: int, fade_s: float = 0.25):
        self.tracks = tracks
        self.sr = sr
        self.fade_s = fade_s
        self.t0 = min(t.start for t in tracks)
        self.t1 = max(t.end(sr) for t in tracks)
        self.frames = int(np.ceil((self.t1 - self.t0) * sr))
        self.channels = tracks[0].data.shape[1]

    def track_start(self, t: PlacedTrack) -> float:
        """Track start relative to the beginning of the merged output (s)."""
        return t.start - self.t0

    def fetch(self, t: PlacedTrack, k0: int, n: int) -> tuple[np.ndarray, np.ndarray]:
        """Return the track's samples and presence weight for output frames [k0, k0+n)."""
        sr, x = self.sr, t.data
        L = len(x)
        a, b = t.placement.offset, t.placement.rate
        k = np.arange(k0, k0 + n, dtype=np.float64)
        u = ((self.t0 + k / sr) - a) / b * sr       # fractional source index
        dur = L / sr
        tau = u / sr
        f = max(0.0, min(self.fade_s, dur / 4))
        w = _fade(tau, f) * _fade(dur - tau - 1.0 / sr, f)

        out = np.zeros((n, x.shape[1]), dtype=np.float32)
        if abs(b - 1.0) < 1e-9:
            shift = int(round((self.t0 - a) * sr))
            idx0 = k0 + shift
            s0, s1 = max(idx0, 0), min(idx0 + n, L)
            if s1 > s0:
                out[s0 - idx0: s1 - idx0] = x[s0:s1]
            return out, w

        # Catmull-Rom cubic interpolation for drift-corrected tracks
        i = np.floor(u).astype(np.int64)
        fr = (u - i).astype(np.float32)[:, None]
        valid = (i >= 0) & (i < L)
        if not valid.any():
            return out, w * 0
        def tap(j):
            jj = np.clip(j, 0, L - 1)
            v = x[jj]
            v[(j < 0) | (j >= L)] = 0.0
            return v
        p0, p1, p2, p3 = tap(i - 1), tap(i), tap(i + 1), tap(i + 2)
        y = 0.5 * (2 * p1 + (p2 - p0) * fr
                   + (2 * p0 - 5 * p1 + 4 * p2 - p3) * fr ** 2
                   + (3 * p1 - p0 - 3 * p2 + p3) * fr ** 3)
        y[~valid] = 0.0
        return y.astype(np.float32), w

    def mix_block(self, k0: int, n: int, mode: str) -> np.ndarray:
        acc = np.zeros((n, self.channels), dtype=np.float64)
        wsum = np.zeros(n, dtype=np.float64)
        remaining = np.ones(n, dtype=np.float64)   # for "fill"
        for t in self.tracks:
            x, w = self.fetch(t, k0, n)
            if mode == "fill":
                wt = w * remaining
                remaining *= (1.0 - w)
            else:
                wt = w
            acc += (wt * t.gain)[:, None] * x
            wsum += w
        if mode == "mean":
            acc /= np.maximum(wsum, 1.0)[:, None]
        return acc.astype(np.float32)


def render(timeline: Timeline, out_path: Path, mode: str = "mean", normalize: bool = False,
           bit_depth: int = 24, stems_dir: Path | None = None, progress=None) -> dict:
    """Render the mix to ``out_path`` (two passes so the level can be set safely)."""
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}")
    sr, ch = timeline.sr, timeline.channels
    block = int(BLOCK_S * sr)
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    stem_files = []
    if stems_dir is not None:
        stems_dir = Path(stems_dir)
        stems_dir.mkdir(parents=True, exist_ok=True)
        for idx, t in enumerate(timeline.tracks):
            p = stems_dir / f"{idx:02d}_{Path(t.name).stem}_aligned.wav"
            stem_files.append((p, sf.SoundFile(str(p), "w", sr, ch, output_subtype(p, bit_depth))))

    fd, tmp_name = tempfile.mkstemp(suffix=".wav", dir=str(out_path.parent))
    os.close(fd)
    peak = 0.0
    try:
        with sf.SoundFile(tmp_name, "w", sr, ch, "FLOAT") as tmp:
            for k0 in range(0, timeline.frames, block):
                n = min(block, timeline.frames - k0)
                y = timeline.mix_block(k0, n, mode)
                peak = max(peak, float(np.abs(y).max(initial=0.0)))
                tmp.write(y)
                for (p, f), t in zip(stem_files, timeline.tracks):
                    x, _ = timeline.fetch(t, k0, n)
                    f.write(np.clip(x, -1.0, 1.0))
                if progress:
                    progress("rendering", min(k0 + n, timeline.frames), timeline.frames)

        target = 10 ** (-1.0 / 20)          # -1 dBFS
        scale = 1.0
        if peak > 0 and (normalize or peak > target):
            scale = target / peak
        with sf.SoundFile(tmp_name) as src, \
                sf.SoundFile(str(out_path), "w", sr, ch, output_subtype(out_path, bit_depth)) as dst:
            for y in src.blocks(blocksize=block, dtype="float32", always_2d=True):
                dst.write(np.clip(y * scale, -1.0, 1.0))
    finally:
        for _, f in stem_files:
            f.close()
        if os.path.exists(tmp_name):
            os.remove(tmp_name)

    return {
        "output": str(out_path),
        "sample_rate": sr,
        "channels": ch,
        "duration_s": timeline.frames / sr,
        "mode": mode,
        "output_gain_db": float(20 * np.log10(scale)) if scale > 0 else None,
        "stems": [str(p) for p, _ in stem_files],
    }
