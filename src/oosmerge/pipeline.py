"""High level API: load files, align them and (optionally) merge them."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .align import MIN_CONFIDENCE, TrackAnalysis, TrackPlacement, align_tracks
from .audio import load_audio, match_channels, resample
from .mix import PlacedTrack, Timeline, loudness_db, render


@dataclass
class LoadedTrack:
    path: Path
    data: np.ndarray
    sr: int

    @property
    def duration(self) -> float:
        return len(self.data) / self.sr


def load_tracks(paths, progress=None) -> list[LoadedTrack]:
    tracks = []
    for i, p in enumerate(paths):
        data, sr = load_audio(p)
        tracks.append(LoadedTrack(Path(p), data, sr))
        if progress:
            progress(f"loaded {Path(p).name} ({len(data) / sr:.1f}s, {sr} Hz, {data.shape[1]} ch)",
                     i + 1, len(paths))
    return tracks


def align(tracks: list[LoadedTrack], reference: int = 0, method: str = "onset",
          max_offset: float | None = None, drift: bool = True, progress=None) -> list[TrackPlacement]:
    if not 0 <= reference < len(tracks):
        raise ValueError(f"reference index {reference} out of range")
    analyses = [TrackAnalysis.from_audio(t.path.name, t.data, t.sr) for t in tracks]
    return align_tracks(analyses, reference, method, max_offset, drift, progress)


def build_timeline(tracks: list[LoadedTrack], placements: list[TrackPlacement], reference: int = 0,
                   sr: int | None = None, channels: int | None = None, gain_match: bool = True,
                   fade_s: float = 0.25) -> Timeline:
    sr = sr or tracks[reference].sr
    channels = channels or min(2, max(t.data.shape[1] for t in tracks))
    placed = []
    for t, pl in zip(tracks, placements):
        data = match_channels(resample(t.data, t.sr, sr), channels)
        placed.append(PlacedTrack(t.path.name, np.ascontiguousarray(data, dtype=np.float32), pl))
    if gain_match:
        ref_db = loudness_db(placed[reference].data, sr)
        for p in placed:
            g_db = float(np.clip(ref_db - loudness_db(p.data, sr), -24.0, 24.0))
            p.gain = 10 ** (g_db / 20)
    # priority order for "fill" mode: reference first, then the rest in input order
    order = [reference] + [i for i in range(len(placed)) if i != reference]
    return Timeline([placed[i] for i in order], sr, fade_s)


def placement_report(tracks: list[LoadedTrack], placements: list[TrackPlacement],
                     timeline: Timeline | None = None) -> list[dict]:
    t0 = timeline.t0 if timeline else min(p.offset for p in placements)
    gains = {}
    if timeline:
        gains = {t.placement.index: 20 * np.log10(t.gain) for t in timeline.tracks}
    rows = []
    for t, p in zip(tracks, placements):
        rows.append({
            "file": str(t.path),
            "duration_s": round(t.duration, 4),
            "start_s": round(p.offset - t0, 5),
            "offset_vs_reference_s": round(p.offset, 5),
            "drift_ppm": round(p.drift_ppm, 2),
            "aligned_to": None if p.parent is None else str(tracks[p.parent].path),
            "confidence": None if p.parent is None else round(p.confidence, 2),
            "reliable": p.parent is None or p.confidence >= MIN_CONFIDENCE,
            "method": p.method,
            "gain_db": round(float(gains[p.index]), 2) if p.index in gains else None,
        })
    return rows


def merge_files(paths, output, reference: int = 0, method: str = "onset",
                max_offset: float | None = None, drift: bool = True, mode: str = "mean",
                sr: int | None = None, gain_match: bool = True, fade_s: float = 0.25,
                normalize: bool = False, bit_depth: int = 24, stems_dir=None,
                progress=None) -> dict:
    tracks = load_tracks(paths, progress)
    placements = align(tracks, reference, method, max_offset, drift, progress)
    tl = build_timeline(tracks, placements, reference, sr, None, gain_match, fade_s)
    info = render(tl, Path(output), mode, normalize, bit_depth,
                  Path(stems_dir) if stems_dir else None, progress)
    info["reference"] = str(tracks[reference].path)
    info["tracks"] = placement_report(tracks, placements, tl)
    return info
