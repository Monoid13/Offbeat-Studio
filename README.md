# Out-of-sync music merger

This repository holds two tools:

| | What it is | Where |
|---|---|---|
| **Consonance** (main app) | Record several takes. The app works out how they fit together musically and merges them into the best-sounding result, using only your own notes. | [`app/`](app/) |
| `oosmerge` | A command-line tool that lines up recordings of the same performance (e.g. several phones at one gig) and merges them. | [`src/oosmerge/`](src/oosmerge/) |

---

## Consonance

### Run it

```bash
cd app
node serve.js        # then open http://localhost:8000
```

There's nothing to install. It's plain JavaScript and runs entirely in the browser, so recordings never leave your device. Microphone access needs `http://localhost` or HTTPS. A GitHub Pages workflow (`.github/workflows/pages.yml`) publishes the `app/` folder once Pages is turned on for the repository (Settings → Pages → Source: GitHub Actions).

### How it works

1. **Hear the notes.** Each take goes through a YIN pitch tracker (FFT-accelerated, 10 ms frames). The pitch contour is split into notes (start, length, pitch, loudness), and the singer's constant tuning offset is measured and removed.
2. **Actions.** None of these change the order of the music or add notes:

   | Action | What it does |
   |---|---|
   | transpose | move a whole take up or down by semitones or octaves |
   | dilate | stretch or squash a take's timing to match the lead's tempo |
   | shift | move a take earlier or later |
   | retune | remove a constant sharp/flat offset |
   | snap to key | move an out-of-key note to the nearest scale note (at most 1 semitone) |
   | tighten rhythm | pull notes toward the beat grid without letting them pass each other |
   | shorten / leave out | used only by the guarantee step below |

3. **Judge with music theory.** The first take, or the one marked "Lead", stays as recorded. For every other take the judge tries combinations of transpose × tempo × shift and scores each one on:
   - harmonic intervals between simultaneous notes (octaves, fifths, thirds and sixths score high; seconds, sevenths and tritones score low; thirds in the low register get a penalty)
   - how much of the time the notes form an allowed chord
   - how well the take fits the key (Krumhansl–Schmuckler key finding)
   - whether note starts line up
   - a small penalty for bigger changes

   The best-scoring combination wins.
4. **Guarantee.** The judge's choices are followed by a final pass through the music in time order. Wherever the notes sounding together aren't one of the allowed chords, the least important clashing note is shortened or left out. Every subset of an allowed chord is itself allowed, and a single note is always allowed, so this pass always finishes. After it, **every moment of the output is an allowed chord, and every note in it is one of your notes**. The tests check this on hundreds of random, deliberately clashing inputs.

   | Chord list | Allowed chords |
   |---|---|
   | Strict | major, minor, power chords |
   | Balanced (default) | the above, plus sus2/sus4, 6, m7, 7 |
   | Rich | the above, plus maj7, add9, m9, 9, m7♭5 |
5. **Sound.** Choose one:
   - **Clean instruments:** keys, pad, pluck, flute or bass synths
   - **Your own recordings, re-tuned:** each note is re-pitched and re-timed with WSOLA time-stretching plus resampling
   - **Both, blended**

   A light reverb is added and the output is normalised to −1 dBFS so it never clips. You can download a WAV, a MIDI file, and a JSON report of every decision.

### Tests

```bash
cd app
npm test
```

### Layout

```
app/
  index.html, styles.css    UI
  js/main.js                recording, uploads, playback, results
  js/worker.js              runs the engine off the UI thread
  js/roll.js                piano-roll drawing
  engine/                   no dependencies; runs in browser, worker and Node
    pitch.js                YIN pitch tracking
    notes.js                note segmentation and tuning
    theory.js               keys, scales, interval scores, chord lists
    actions.js              transpose / dilate / shift / snap / quantize
    score.js                harmony, rhythm and tempo scoring
    arrange.js              the judge
    resolve.js              the guarantee pass
    render.js               synths, voice re-pitching, reverb, mastering
    files.js                WAV and MIDI export
    demo.js                 demo takes
  tests/
```

---

## `oosmerge` (command-line sync tool)

This tool aligns recordings of the **same** performance by cross-correlation (onset envelopes or GCC-PHAT), corrects clock drift between devices, and mixes them.

```bash
pip install -e .
oosmerge align phone1.mp4 phone2.m4a board.wav
oosmerge merge phone1.mp4 phone2.m4a board.wav -o gig.flac --mode fill --stems aligned/
```

Modes:
- `mean`: blend wherever takes overlap
- `sum`: layer separate parts
- `fill`: stitch partial recordings, filling gaps

Run `oosmerge merge --help` for every option. Run the tests with `pytest`.
