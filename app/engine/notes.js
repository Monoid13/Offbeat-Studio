// Turn a pitch contour into discrete notes.

import { median } from './dsp.js';
import { trackPitch } from './pitch.js';

export const MIN_NOTE_S = 0.08;

/**
 * Note shape used throughout the engine:
 * { id, track, start, dur, pitch (float midi as sung), vel (0..1),
 *   midi (int, after actions), srcStart, srcDur, srcPitch }
 */
export function segmentNotes(contour, trackId = 0, opts = {}) {
  const { midi, rmsDb, times, hop } = contour;
  const n = midi.length;
  const tol = opts.pitchTolerance ?? 0.8;   // semitones a note may wander (vibrato)
  const maxGap = opts.maxGapFrames ?? 2;
  const onsetDb = opts.onsetDb ?? 6;

  // 5-frame median smoothing over voiced frames
  const sm = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(midi[i])) continue;
    const w = [];
    for (let k = -2; k <= 2; k++) {
      const v = midi[i + k];
      if (i + k >= 0 && i + k < n && !Number.isNaN(v)) w.push(v);
    }
    sm[i] = median(w);
  }

  const raw = [];
  let cur = null;
  let gap = 0;
  const close = () => {
    if (cur && cur.frames.length) raw.push(cur);
    cur = null; gap = 0;
  };
  for (let i = 0; i < n; i++) {
    const v = sm[i];
    if (Number.isNaN(v)) {
      if (cur && ++gap > maxGap) close();
      continue;
    }
    const onset = i >= 3 && rmsDb[i] - Math.min(rmsDb[i - 1], rmsDb[i - 2], rmsDb[i - 3]) > onsetDb;
    if (cur) {
      const ref = median(cur.recent);
      if (Math.abs(v - ref) > tol || (onset && cur.frames.length * hop > MIN_NOTE_S)) close();
    }
    if (!cur) cur = { first: i, frames: [], recent: [], db: [] };
    gap = 0;
    cur.frames.push(v);
    cur.db.push(rmsDb[i]);
    cur.last = i;
    cur.recent.push(v);
    if (cur.recent.length > 8) cur.recent.shift();
  }
  close();

  let notes = raw.map((r) => ({
    start: times[r.first] - hop / 2,
    dur: (r.last - r.first + 1) * hop,
    pitch: median(r.frames),
    db: r.db.reduce((a, b) => a + b, 0) / r.db.length,
  }));

  // merge fragments split only by jitter
  const merged = [];
  for (const nt of notes) {
    const prev = merged[merged.length - 1];
    if (prev && nt.start - (prev.start + prev.dur) < 0.04 && Math.abs(nt.pitch - prev.pitch) < 0.5 &&
        (prev.dur < MIN_NOTE_S || nt.dur < MIN_NOTE_S)) {
      const total = prev.dur + nt.dur;
      prev.pitch = (prev.pitch * prev.dur + nt.pitch * nt.dur) / total;
      prev.db = (prev.db * prev.dur + nt.db * nt.dur) / total;
      prev.dur = nt.start + nt.dur - prev.start;
    } else merged.push({ ...nt });
  }
  notes = merged.filter((nt) => nt.dur >= MIN_NOTE_S);

  const topDb = Math.max(-120, ...notes.map((x) => x.db));
  return notes.map((nt, i) => ({
    id: `${trackId}:${i}`,
    track: trackId,
    start: nt.start,
    dur: nt.dur,
    pitch: nt.pitch,
    vel: Math.max(0.35, Math.min(1, 1 + (nt.db - topDb) / 40)),
    midi: Math.round(nt.pitch),
    srcStart: nt.start,
    srcDur: nt.dur,
    srcPitch: nt.pitch,
  }));
}

/** Systematic tuning offset (semitones, -0.5..0.5) — e.g. a singer who is always 30 cents flat. */
export function tuningOffset(notes) {
  let sx = 0, sy = 0;
  for (const n of notes) {
    const a = 2 * Math.PI * (n.pitch - Math.round(n.pitch));
    sx += Math.cos(a) * n.dur;
    sy += Math.sin(a) * n.dur;
  }
  if (sx === 0 && sy === 0) return 0;
  return Math.atan2(sy, sx) / (2 * Math.PI);
}

/** Full analysis of one recording. */
export function analyzeRecording(samples, sr, trackId = 0, opts = {}) {
  const contour = trackPitch(samples, sr, opts);
  const notes = segmentNotes(contour, trackId, opts);
  const tuning = tuningOffset(notes);
  for (const n of notes) {
    n.fine = n.pitch - tuning;          // retuned, still fractional
    n.midi = Math.round(n.fine);
  }
  // a thinned contour for display (every 2nd frame)
  const view = [];
  for (let i = 0; i < contour.midi.length; i += 2) {
    view.push([+contour.times[i].toFixed(3), Number.isNaN(contour.midi[i]) ? null : +contour.midi[i].toFixed(2)]);
  }
  return { id: trackId, duration: contour.duration, notes, tuning, contour: view };
}
