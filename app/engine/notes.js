// Turn a pitch contour into discrete notes.

import { median, rms, highpass } from './dsp.js';
import { trackPitch } from './pitch.js';
import { noiseProfile, suppress, f0Lookup } from './denoise.js';

export const MIN_NOTE_S = 0.08;

/**
 * Note shape used throughout the engine:
 * { id, track, start, dur, pitch (float midi as sung), vel (0..1),
 *   midi (int, after actions), srcStart, srcDur, srcPitch }
 */
export function segmentNotes(contour, trackId = 0, opts = {}) {
  const { midi, rmsDb, times, hop, aperiodicity } = contour;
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
    const env = contour.shortDb ?? rmsDb;
    const onset = i >= 3 && env[i] - Math.min(env[i - 1], env[i - 2], env[i - 3]) > onsetDb;
    if (cur) {
      const ref = median(cur.recent);
      if (Math.abs(v - ref) > tol || (onset && cur.frames.length * hop > MIN_NOTE_S)) close();
    }
    if (!cur) cur = { first: i, frames: [], recent: [], db: [], aper: [] };
    gap = 0;
    cur.frames.push(v);
    cur.db.push(rmsDb[i]);
    cur.aper.push(aperiodicity ? aperiodicity[i] : 0);
    cur.last = i;
    cur.recent.push(v);
    if (cur.recent.length > 8) cur.recent.shift();
  }
  close();

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  let notes = raw.map((r) => {
    const pitch = median(r.frames);
    return {
      start: times[r.first] - hop / 2,
      dur: (r.last - r.first + 1) * hop,
      pitch,
      db: mean(r.db),
      aper: mean(r.aper),                                            // roughness / breathiness
      wobble: Math.sqrt(mean(r.frames.map((v) => (v - pitch) ** 2))), // pitch instability (semitones)
    };
  });

  // merge fragments split only by jitter
  const merged = [];
  for (const nt of notes) {
    const prev = merged[merged.length - 1];
    if (prev && nt.start - (prev.start + prev.dur) < 0.04 && Math.abs(nt.pitch - prev.pitch) < 0.5 &&
        (prev.dur < MIN_NOTE_S || nt.dur < MIN_NOTE_S)) {
      const total = prev.dur + nt.dur;
      prev.pitch = (prev.pitch * prev.dur + nt.pitch * nt.dur) / total;
      prev.db = (prev.db * prev.dur + nt.db * nt.dur) / total;
      prev.aper = (prev.aper * prev.dur + nt.aper * nt.dur) / total;
      prev.wobble = Math.max(prev.wobble, nt.wobble);
      prev.dur = nt.start + nt.dur - prev.start;
    } else merged.push({ ...nt });
  }
  notes = merged.filter((nt) => nt.dur >= MIN_NOTE_S);

  const topDb = Math.max(-120, ...notes.map((x) => x.db));
  const medDb = median(notes.map((x) => x.db));
  return notes.map((nt, i) => {
    const q = noteQuality(nt, medDb);
    return {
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
      db: nt.db,
      quality: q.quality,
      harsh: q.harsh,
    };
  });
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

/**
 * How clean a note sounds, 0..1. Shouting and screaming show up as rough tone (high
 * aperiodicity), an unsteady pitch, and being much louder than the rest of the take.
 */
export function noteQuality(nt, medianDb) {
  const qRough = clamp01(1 - (nt.aper - 0.1) / 0.15);
  const qSteady = clamp01(1 - (nt.wobble - 0.4) / 0.8);
  const loud = nt.db - medianDb;
  const qLoud = clamp01(1 - (loud - 6) / 10);
  const quality = qRough * qSteady * (0.5 + 0.5 * qLoud);
  const harsh = nt.aper > 0.16 || nt.wobble > 0.8 || (loud > 8 && nt.aper > 0.1) || quality < 0.45;
  return { quality, harsh };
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

/** 16 ms loudness (dB) of `x` at the given frame times. */
function shortEnvelope(x, sr, times) {
  const half = Math.round(0.008 * sr);
  const out = new Float32Array(times.length);
  for (let f = 0; f < times.length; f++) {
    const c = Math.round(times[f] * sr);
    let e = 0, n = 0;
    for (let i = Math.max(0, c - half); i < Math.min(x.length, c + half); i++) { e += x[i] * x[i]; n++; }
    out[f] = 10 * Math.log10(e / Math.max(1, n) + 1e-12);
  }
  return out;
}

/**
 * Full analysis of one recording. Returns the analysis (notes, tuning, contour, noise report)
 * with `cleaned` attached: the noise-reduced voice used for playback and for rendering
 * "your own recordings".
 */
export function analyzeRecording(samples, sr, trackId = 0, opts = {}) {
  const doDenoise = opts.denoise !== false;
  let forPitch = samples;
  let noise = null;
  let profile = null;
  if (doDenoise) {
    samples = highpass(samples, sr, 55);   // rumble (wind, traffic, handling) carries no melody
    profile = noiseProfile(samples, sr);
    const stage1 = suppress(samples, sr, profile);
    forPitch = stage1.samples;
    const inRms = rms(samples), outRms = rms(stage1.samples);
    const removedDb = 20 * Math.log10((inRms + 1e-12) / (outRms + 1e-12));
    noise = {
      snrDb: stage1.snrDb == null ? null : Math.round(stage1.snrDb * 10) / 10,
      removedDb: Math.round(removedDb * 10) / 10,
      hum: profile.hum,
      changing: profile.changing,
    };
  }
  const contour = trackPitch(forPitch, sr, opts);
  const cleaned = doDenoise
    ? suppress(samples, sr, profile, { f0At: f0Lookup(contour) }).samples
    : Float32Array.from(samples);
  // note starts are found on the harmonic-cleaned voice, where little noise is left
  if (doDenoise) contour.shortDb = shortEnvelope(cleaned, sr, contour.times);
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
  const analysis = {
    id: trackId, duration: contour.duration, notes, tuning, contour: view, noise,
    harshNotes: notes.filter((n) => n.harsh).length,
  };
  // backwards-compatible shape: analysis fields at top level, cleaned audio alongside
  return Object.assign(analysis, { cleaned });
}
