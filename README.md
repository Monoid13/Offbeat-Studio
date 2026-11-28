# Out-of-sync music merger

`oosmerge` takes several recordings of the same music that don't line up in time and merges them into one file. For example:

- several phones that filmed the same gig, each starting and stopping at different times
- band members who each recorded their own part of a song
- a board feed plus an audience mic from the same show

The tool works out how far apart the recordings are and fixes any clock drift between the devices. It matches their levels and then mixes them. You can also export each track aligned to a shared timeline for import into a DAW.

## Install

```bash
pip install -e .
```

Requires Python ≥ 3.9, `numpy`, `scipy` and `soundfile`. WAV, FLAC, OGG and MP3 are read directly. If `ffmpeg` is installed, anything it can decode also works, including M4A/AAC and the audio track of MP4/MOV videos.

## Usage

See how the files line up without writing anything:

```bash
oosmerge align phone1.mp4 phone2.m4a board.wav
```

```
 #       start      drift    conf     gain  file
------------------------------------------------
 0      0.000s     0.0ppm     ref           phone1.mp4
 1     95.000s   -40.0ppm   154.5           phone2.m4a
 2    300.000s     0.0ppm   125.1           board.wav
```

Merge them:

```bash
oosmerge merge phone1.mp4 phone2.m4a board.wav -o gig.flac --mode fill --stems aligned/ --report gig.json
```

| option | meaning |
| --- | --- |
| `-r N` | which file is the reference timeline (default: the first) |
| `--mode mean` | average wherever tracks overlap (default) |
| `--mode sum` | layer the tracks, for separate parts of one song |
| `--mode fill` | use the reference wherever it exists and fill gaps from the others in input order, with crossfades. Use this to stitch partial recordings together |
| `-m onset` | match by rhythm (spectral-flux onsets). Works across different instruments and mics (default) |
| `-m waveform` | match by GCC-PHAT waveform correlation. The sharpest option when every file captured the same sound |
| `-m auto` | try both and keep the more confident result |
| `--max-offset S` | only search offsets within ±S seconds |
| `--no-drift` | turn off clock-drift correction |
| `--stems DIR` | also write each track aligned and padded to the full timeline |
| `--no-gain-match`, `--normalize`, `--fade S`, `--sample-rate`, `--bit-depth` | level and output options |

The exit code is `2` if any alignment has low confidence. When that happens, listen to the result or set `--max-offset`.

## How it works

1. **Analysis.** Each file is mixed to mono and resampled to 16 kHz. A spectral-flux onset envelope (100 frames/s) is computed from 40 log-spaced bands. The envelope reflects rhythm rather than timbre or level.
2. **Coarse offset.** The envelopes (or the waveforms, with GCC-PHAT) of every pair of files are cross-correlated with an FFT. Confidence is the peak-to-sidelobe ratio of the correlation.
3. **Refinement.** GCC-PHAT runs on a segment of up to 30 s within ±50 ms of the coarse estimate. Parabolic peak interpolation then gives sub-sample precision.
4. **Graph.** The tool builds a maximum-confidence spanning tree rooted at the reference. A file that never overlaps the reference can still be placed through one that does.
5. **Drift.** Local offsets are measured in windows across each linked overlap. A weighted linear fit with outlier rejection gives the clock-rate ratio. Phone clocks commonly differ by 10–100 ppm, which is up to 0.36 s per hour.
6. **Mixing.** Output is rendered block by block. Drifting tracks are resampled with cubic interpolation, and raised-cosine fades are applied where tracks enter or leave. The mix is written in two passes so it never clips.

## Python API

```python
from oosmerge import merge_files
info = merge_files(["a.wav", "b.wav"], "out.wav", mode="fill")
print(info["tracks"])
```

## Tests

```bash
pip install -e '.[test]'
pytest
```
