# Out-of-sync music merger

This repository holds two tools:

| | What it is | Where |
|---|---|---|
| **Consonance** (main app) | Record several takes. The app works out how they fit together musically and merges them into the best-sounding result, using only your own notes. | [`app/`](app/) |
| `oosmerge` | A command-line tool that lines up recordings of the same performance (e.g. several phones at one gig) and merges them. | [`src/oosmerge/`](src/oosmerge/) |

---

## Consonance

### Download

Get the app for Windows, macOS or Linux, or the web version, from the [Releases page](https://github.com/Monoid13/Offbeat-Studio/releases/latest). The release notes explain first-launch steps for the unsigned apps.

### Desktop app (from source)

```bash
cd desktop
npm install
npm start            # run it
npm run dist         # build installers for the current OS into desktop/dist
```

The desktop app (`desktop/`) is an Electron shell around the same code in `app/`. It's served from a private `app://` origin, so the microphone, modules and workers work offline.

### Publish a release

1. Bump `version` in `desktop/package.json`.
2. Push a tag, e.g. `git tag v1.1.0 && git push origin v1.1.0`.

The **Release** workflow then:
- runs the tests
- smoke-tests the app (it runs the demo merge inside Electron)
- builds Windows (installer and portable), macOS (Intel and Apple Silicon) and Linux (AppImage and .deb), plus a web zip
- publishes them all as a GitHub Release, with `desktop/RELEASE_NOTES.md` as the description

### Run it in a browser

```bash
cd app
node serve.js        # then open http://localhost:8000
```

There's nothing to install. It's plain JavaScript and runs entirely in the browser, so recordings never leave your device. Microphone access needs `http://localhost` or HTTPS. A GitHub Pages workflow (`.github/workflows/pages.yml`) publishes the `app/` folder once Pages is turned on for the repository (Settings → Pages → Source: GitHub Actions).

### How it works

0. **Remove background noise** (`engine/denoise.js`). This works even when the noise is somewhat louder than the singer.
   - **Learn the noise spectrum.** Three estimates are combined:
     - the quietest level of each frequency over a few seconds (follows changing noise)
     - a low percentile over the whole take (steady noise and mains hum)
     - a version smoothed across frequency, so the narrow peaks of a voice aren't mistaken for noise
   - **Suppress the noise** with a Wiener-style gain.
   - **Keep only the voice's harmonics.** Once the pitch is known, only energy at f0, 2·f0, 3·f0… is kept during sung notes. This removes noise sitting between the harmonics, and also smooths raspy tone.
   - **Cut rumble** below 55 Hz (wind, traffic, handling).

   In the tests, white noise 3 dB louder than the voice, or pink noise plus mains hum 6 dB louder, still gives every note exactly right. Without this step, no notes are heard at all.
1. **Hear the notes** (`engine/pitch.js`). Three methods work together:
   - **harmonic-sum salience:** adds up the spectrum at each candidate pitch's harmonics, so it is robust to noise
   - **a Viterbi path:** follows the smoothest likely melody over time
   - **YIN:** fine-tunes each frame's pitch and decides whether the frame is sung

   The contour is split into notes (start, length, pitch, loudness). Note starts are found on the cleaned voice, and the singer's constant tuning offset is measured and removed.
1b. **Spot harsh notes and messy takes** (`engine/tidy.js`).
   - **Harsh notes:** shouted or screamed notes show up as rough tone, an unsteady pitch, or being much louder than the rest of the take. Each note gets a quality score. The tidy step then:
     - joins notes that were broken into fragments
     - removes glitches and rough blips
     - moves screamed notes and wild leaps by whole octaves into a comfortable range (E2–C6)
     - evens out loudness
   - **Messy takes:** random-sounding singing (out of key, jumpy, uneven rhythm) gets smoothed phrasing and gentle rhythm tightening.
   - **Your own voices:** with "your own recordings" chosen, harsh notes are played by the clean instrument instead, so a scream never reaches the output.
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
4b. **Build the rhythm** (`engine/rhythm.js`, explained in the app by `engine/story.js`):
   1. **Measure the beat:** autocorrelate the lead's note starts. Each candidate beat is backed by repeats at 2× and 3× its length, so both 4/4 and 3/4 are found.
   2. **Line up the grid:** take the circular mean of the note starts around the beat.
   3. **Choose the feel:** straight or triplet, whichever grid the notes sit closer to, relative to random timing.
   4. **Find the bar:** 3 or 4 beats, from which beat positions get the strongest notes. Bar 1 starts with the first note unless the accents clearly say otherwise.
   5. **Fit the other takes:** each take's speed and start are scored on harmony and on how many note starts land together.
   6. **Tighten:** notes are pulled part of the way to the grid ("Gentle" = 35%), never past a neighbour.

   Every step is shown in the app with the actual numbers.
5. **Sound.** Choose one:
   - **Clean instruments:** keys, pad, pluck, flute or bass synths
   - **Your own recordings, re-tuned:** each note is re-pitched and re-timed with WSOLA time-stretching plus resampling
   - **Both, blended**

   The final mix:
   - warmer instruments that follow playing strength and register, each with a gentle tone filter
   - the lead in front and the other parts spread left and right
   - note-to-note loudness evened out
   - a feedback-delay-network reverb
   - glue compression, a soft limiter and a fade-out, peaking at −1 dBFS so it never clips

   You can download a WAV, a MIDI file, and a JSON report of every decision.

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
    denoise.js              background-noise removal
    pitch.js                noise-robust pitch tracking (harmonic sum + Viterbi + YIN)
    notes.js                note segmentation, tuning, harsh-note detection
    tidy.js                 cleanup of shouted / screamed / random singing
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
