import json
import subprocess
import sys

import numpy as np
import pytest
import soundfile as sf

from oosmerge.align import TrackPlacement
from oosmerge.cli import main
from oosmerge.mix import PlacedTrack, Timeline, render
from synth import mic, performance, stretch

SR = 22050


def _write(path, x, sr=SR):
    sf.write(str(path), x, sr, subtype="PCM_24")
    return path


def _best_lag(a, b, max_lag):
    """Lag (samples) maximising correlation of a against b."""
    n = min(len(a), len(b)) - 2 * max_lag
    scores = [np.dot(a[max_lag + k: max_lag + k + n], b[max_lag: max_lag + n])
              for k in range(-max_lag, max_lag + 1)]
    return int(np.argmax(scores)) - max_lag


def test_timeline_fill_reproduces_reference():
    rng = np.random.default_rng(0)
    a = rng.uniform(-0.5, 0.5, (SR * 3, 1)).astype(np.float32)
    b = rng.uniform(-0.5, 0.5, (SR * 3, 1)).astype(np.float32)
    tl = Timeline([PlacedTrack("a", a, TrackPlacement(0, 0.0)),
                   PlacedTrack("b", b, TrackPlacement(1, 2.0))], SR, fade_s=0.1)
    assert tl.frames == SR * 5
    y = tl.mix_block(0, tl.frames, "fill")
    # well inside A, A is used unchanged
    np.testing.assert_allclose(y[SR // 2: 2 * SR, 0], a[SR // 2: 2 * SR, 0], atol=1e-6)
    # after A ends, B (shifted by 2 s) takes over
    np.testing.assert_allclose(y[int(3.5 * SR): int(4.5 * SR), 0],
                               b[int(1.5 * SR): int(2.5 * SR), 0], atol=1e-6)


def test_timeline_drift_interpolation_matches_shift():
    """With rate ~1 the cubic path must agree with the integer-shift path."""
    t = np.arange(SR * 2) / SR
    x = (0.5 * np.sin(2 * np.pi * 220 * t))[:, None].astype(np.float32)
    pl_exact = TrackPlacement(0, 0.5, 1.0)
    pl_drift = TrackPlacement(0, 0.5, 1.0 + 1e-8 + 1e-9)
    tl1 = Timeline([PlacedTrack("x", x, pl_exact)], SR, fade_s=0)
    tl2 = Timeline([PlacedTrack("x", x, pl_drift)], SR, fade_s=0)
    y1, _ = tl1.fetch(tl1.tracks[0], 100, SR)
    y2, _ = tl2.fetch(tl2.tracks[0], 100, SR)
    np.testing.assert_allclose(y1, y2, atol=2e-3)


def test_render_prevents_clipping(tmp_path):
    x = np.full((SR, 1), 0.9, dtype=np.float32)
    tl = Timeline([PlacedTrack("a", x, TrackPlacement(0)), PlacedTrack("b", x, TrackPlacement(1))],
                  SR, fade_s=0)
    info = render(tl, tmp_path / "out.wav", mode="sum")
    y, _ = sf.read(str(tmp_path / "out.wav"))
    assert np.abs(y).max() <= 10 ** (-1 / 20) + 1e-4
    assert info["output_gain_db"] < 0


def test_cli_end_to_end(tmp_path):
    perf = performance(70, SR, seed=11)
    # three phones recording overlapping parts of one gig, one with clock drift
    a = mic(perf[: 40 * SR], SR, seed=1)
    b = mic(perf[25 * SR:], SR, seed=2, gain=0.25, cutoff=2500)
    c = mic(stretch(perf[10 * SR: 60 * SR], 1 - 80e-6), SR, seed=3, gain=1.2)
    stereo_b = np.stack([b, 0.9 * b], axis=1)
    files = [_write(tmp_path / "a.wav", a), _write(tmp_path / "b.flac", stereo_b),
             _write(tmp_path / "c.wav", c)]
    out, report, stems = tmp_path / "merged.wav", tmp_path / "report.json", tmp_path / "stems"

    rc = main(["merge", *map(str, files), "-o", str(out), "--report", str(report),
               "--stems", str(stems), "-q", "--method", "waveform"])
    assert rc == 0
    info = json.loads(report.read_text())
    rows = info["tracks"]
    assert [r["start_s"] for r in rows] == pytest.approx([0, 25, 10], abs=0.003)
    # c was shortened by 80 ppm, so its clock runs fast relative to the reference
    assert rows[2]["drift_ppm"] == pytest.approx(80, abs=10)
    assert all(r["reliable"] for r in rows)

    y, sr = sf.read(str(out))
    assert sr == SR and y.shape[1] == 2
    assert len(y) / sr == pytest.approx(70, abs=0.05)

    # every aligned stem lines up with the same "microphone" applied to the whole performance
    chains = [dict(seed=1), dict(seed=2, gain=0.25, cutoff=2500), dict(seed=3, gain=1.2)]
    for f, kw in zip(sorted(stems.iterdir()), chains):
        s, _ = sf.read(str(f))
        ref = mic(perf, SR, **kw)[: len(s)]
        lag = _best_lag(s[:, 0], ref, max_lag=40)
        assert abs(lag) <= 1, (f.name, lag)


def test_cli_align_json(tmp_path):
    perf = performance(30, SR, seed=12)
    files = [_write(tmp_path / "x.wav", perf[: 20 * SR]), _write(tmp_path / "y.wav", perf[7 * SR:])]
    proc = subprocess.run([sys.executable, "-m", "oosmerge", "align", *map(str, files), "--json", "-q"],
                          capture_output=True, text=True,
                          env={"PYTHONPATH": str(__import__("pathlib").Path(__file__).parents[1] / "src")})
    assert proc.returncode == 0, proc.stderr
    rows = json.loads(proc.stdout)["tracks"]
    assert rows[1]["start_s"] - rows[0]["start_s"] == pytest.approx(7, abs=0.002)


def test_cli_reports_missing_file(tmp_path, capsys):
    rc = main(["align", str(tmp_path / "nope.wav"), str(tmp_path / "nope2.wav")])
    assert rc == 1
    assert "no such file" in capsys.readouterr().err


@pytest.mark.skipif(not __import__("shutil").which("ffmpeg"), reason="ffmpeg not installed")
def test_ffmpeg_fallback(tmp_path):
    from oosmerge.audio import load_audio
    perf = performance(5, SR, seed=1)
    wav = _write(tmp_path / "in.wav", perf)
    m4a = tmp_path / "in.m4a"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(wav), "-c:a", "aac", str(m4a)], check=True)
    data, sr = load_audio(m4a)
    assert sr == SR and data.shape[1] == 1
    assert len(data) / sr == pytest.approx(5, abs=0.1)
