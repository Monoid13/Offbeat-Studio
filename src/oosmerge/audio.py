"""Audio loading, resampling and conversion helpers."""

from __future__ import annotations

import json
import shutil
import subprocess
from fractions import Fraction
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly


class AudioLoadError(RuntimeError):
    pass


def _load_with_ffmpeg(path: Path) -> tuple[np.ndarray, int]:
    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        raise AudioLoadError(
            f"cannot decode {path}: format not supported by libsndfile and ffmpeg is not installed"
        )
    probe = subprocess.run(
        [ffprobe, "-v", "error", "-select_streams", "a:0",
         "-show_entries", "stream=sample_rate,channels", "-of", "json", str(path)],
        capture_output=True, text=True,
    )
    if probe.returncode != 0:
        raise AudioLoadError(f"ffprobe failed on {path}: {probe.stderr.strip()}")
    streams = json.loads(probe.stdout or "{}").get("streams") or []
    if not streams:
        raise AudioLoadError(f"{path} has no audio stream")
    sr = int(streams[0]["sample_rate"])
    channels = int(streams[0]["channels"])
    proc = subprocess.run(
        [ffmpeg, "-v", "error", "-i", str(path), "-map", "a:0",
         "-f", "f32le", "-acodec", "pcm_f32le", "-ac", str(channels), "-ar", str(sr), "-"],
        capture_output=True,
    )
    if proc.returncode != 0:
        raise AudioLoadError(f"ffmpeg failed on {path}: {proc.stderr.decode(errors='replace').strip()}")
    data = np.frombuffer(proc.stdout, dtype=np.float32).reshape(-1, channels)
    return data.copy(), sr


def load_audio(path: str | Path) -> tuple[np.ndarray, int]:
    """Load an audio (or video) file as float32 array of shape (frames, channels)."""
    path = Path(path)
    if not path.exists():
        raise AudioLoadError(f"no such file: {path}")
    try:
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    except (sf.LibsndfileError, RuntimeError, TypeError):
        data, sr = _load_with_ffmpeg(path)
    if data.shape[0] == 0:
        raise AudioLoadError(f"{path} contains no audio")
    return data, int(sr)


def resample(x: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """Polyphase resampling along axis 0."""
    if sr_in == sr_out:
        return x
    frac = Fraction(sr_out, sr_in)
    y = resample_poly(x, frac.numerator, frac.denominator, axis=0)
    return y.astype(np.float32, copy=False)


def to_mono(x: np.ndarray) -> np.ndarray:
    return x.mean(axis=1) if x.ndim == 2 else x


def match_channels(x: np.ndarray, channels: int) -> np.ndarray:
    """Convert (frames, ch) to the requested channel count."""
    ch = x.shape[1]
    if ch == channels:
        return x
    if ch == 1:
        return np.repeat(x, channels, axis=1)
    if channels == 1:
        return x.mean(axis=1, keepdims=True)
    if ch > channels:
        return x[:, :channels]
    # more channels requested than available: pad by repeating the last channel
    return np.concatenate([x, np.repeat(x[:, -1:], channels - ch, axis=1)], axis=1)


def output_subtype(path: Path, bit_depth: int) -> str:
    ext = path.suffix.lower()
    if ext == ".flac":
        return {16: "PCM_16", 24: "PCM_24"}.get(bit_depth, "PCM_24")
    if ext in (".ogg", ".oga"):
        return "VORBIS"
    return {16: "PCM_16", 24: "PCM_24", 32: "FLOAT"}.get(bit_depth, "PCM_24")
