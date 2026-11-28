## What's new in 1.2.0

- **Volume slider** at the top of the app, from 0% to **300%**:
  - it turns sound up beyond normal as well as down
  - a built-in limiter stops loud settings from distorting
  - a speaker button mutes and unmutes
  - your setting is remembered
- **Louder by default:**
  - the finished song is mastered to a fuller listening level, about 4.6 dB louder than 1.0
  - recorded takes are previewed at a normal level, even if the microphone recorded them quietly

## What's new in 1.1.0

- **A more pleasant sound:**
  - warmer instruments that soften on high or quiet notes
  - a smooth, natural-sounding reverb
  - the lead sits in front, the other parts are spread left and right
  - loudness is evened out between notes
  - gentle compression, soft limiting and a fade-out at the end

  The mix is about 4 dB fuller at the same peak level. No notes are added.
- **The rhythm explained step by step.** The result page now shows exactly how the rhythm was built, with the real numbers at each step:
  - finding the note starts
  - measuring the beat, and the other tempos considered
  - lining up the grid
  - choosing straight or triplet feel
  - finding the bar (3/4 or 4/4)
  - the speeds and start positions tried for every take
  - how far each note was pulled to the beat
  - phrasing
  - the final result
- **Smarter rhythm:**
  - recognises waltz time (3/4) and triplet feel
  - places bar 1 correctly
  - shows beat and bar lines on the piano roll
- **New default "Gentle" rhythm tightening:** notes are pulled 35% of the way to the beat, which keeps a human feel.

## What's new in 1.0.1

- **Recording fixed.** The recorder was rebuilt so it works across systems and browsers:
  - **macOS desktop app:** it now asks macOS for microphone permission (previously recording was silently blocked).
  - **Firefox:** fixed a crash when the microphone and speakers run at different sample rates.
  - **Safari and iPhone:** fixed a silent audio engine.
  - **Safer capture:** the audio is now captured raw, with a compressed backup, so a browser quirk can no longer lose a take.
- **Clear messages** when the microphone is blocked, missing, busy in another app, or sending silence, with steps to fix it.

Record a few takes. Consonance works out the best way they fit together, using only the notes you sang or played, and turns them into one piece of music.

## Download

| System | File |
|---|---|
| Windows | `Consonance-…-windows-setup.exe` (installer) or `…-windows-portable.exe` (no install needed) |
| macOS, Apple Silicon (M1 and later) | `Consonance-…-mac-arm64.dmg` |
| macOS, Intel | `Consonance-…-mac-x64.dmg` |
| Linux | `Consonance-…-linux-x86_64.AppImage`, or `…-linux-amd64.deb` for Debian/Ubuntu |
| Any browser | `Consonance-…-web.zip`: unzip it and run `node serve.js`, or put it on any web host |

### First launch

The apps are not code-signed, so your system will warn you the first time.

- **Windows:** if SmartScreen appears, click *More info*, then *Run anyway*.
- **macOS:** open the `.dmg` and drag Consonance to Applications. The first time, right-click the app and choose *Open*. If macOS says the app "is damaged", run this in Terminal once:
  ```
  xattr -cr /Applications/Consonance.app
  ```
- **Linux:** make the AppImage executable (`chmod +x Consonance-*.AppImage`) and run it.

## What it does

- **Record or upload takes.** Works best with one voice or instrument per take: singing, humming, whistling, or a single guitar or keyboard line.
- **Background noise removal.** Works even when the noise is a bit louder than you. Hiss, fans, hum and rumble are all handled.
- **Hears your notes,** and corrects a singer who is consistently sharp or flat.
- **A music-theory judge fits the takes together.** For each take it tries transposing it, changing its tempo, moving it in time, and moving out-of-key notes into the key. It keeps the combination whose intervals and chords sound best.
- **Guaranteed clean harmony.** Every moment of the result is a chord from the list you choose (Strict, Balanced or Rich). Nothing is ever added that you didn't sing or play: notes are only moved, shortened or left out.
- **Copes with harsh or messy takes.** Shouting, screaming and random singing are tidied:
  - broken notes are joined and glitches removed
  - screams are brought into a comfortable range
  - loudness is evened out
  - erratic rhythm is gently tightened
- **Sound:** play the result with clean instruments, your own re-tuned recordings, or both. Export WAV, MIDI and a report of every decision.

Everything runs on your computer. Nothing is uploaded.
