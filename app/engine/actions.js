// Order-preserving actions on a track's notes. None of these ever create a note.
//
//   shift      move the whole track in time
//   dilate     stretch / squash the track's timing (tempo change)
//   transpose  move every note by the same number of semitones
//   retune     correct a constant tuning offset (done at analysis time)
//   snapToKey  move off-key notes to the nearest scale note (<= 1 semitone)
//   quantize   pull note starts toward a beat grid, never past their neighbours
//   trim/drop  shorten or remove notes (used by the resolver)

import { scalePcs } from './theory.js';
import { MIN_NOTE_S } from './notes.js';

const clone = (n) => ({ ...n });

export function transformTrack(notes, { shift = 0, dilate = 1, transpose = 0 } = {}) {
  return notes.map((n) => {
    const m = clone(n);
    m.start = shift + n.start * dilate;
    m.dur = n.dur * dilate;
    m.dilate = (n.dilate ?? 1) * dilate;
    m.midi = n.midi + transpose;
    m.fine = (n.fine ?? n.midi) + transpose;
    return m;
  });
}

export function snapToKey(notes, key) {
  const pcs = new Set(scalePcs(key));
  let changed = 0;
  const out = notes.map((n) => {
    const pc = ((n.midi % 12) + 12) % 12;
    if (pcs.has(pc)) return n;
    const fine = n.fine ?? n.midi;
    const up = pcs.has((pc + 1) % 12), down = pcs.has((pc + 11) % 12);
    let dir;
    if (up && down) dir = fine >= n.midi ? 1 : -1;
    else dir = up ? 1 : -1;
    changed++;
    return { ...n, midi: n.midi + dir, snapped: true };
  });
  return { notes: out, changed };
}

/**
 * Pull note starts toward a grid. `strength` 0..1. Order and monophony are preserved:
 * a note never moves before the previous note's (new) start + MIN_NOTE_S.
 */
export function quantize(notes, grid, phase = 0, strength = 0.5) {
  if (!grid || strength <= 0 || !notes.length) return { notes, changed: 0 };
  const out = [];
  let changed = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const target = phase + Math.round((n.start - phase) / grid) * grid;
    let start = n.start + strength * (target - n.start);
    const prev = out[out.length - 1];
    if (prev && start < prev.start + MIN_NOTE_S) start = n.start;
    const end = n.start + n.dur;
    const m = { ...n, start, dur: Math.max(MIN_NOTE_S, end - start) };
    if (Math.abs(start - n.start) > 1e-4) changed++;
    out.push(m);
  }
  return { notes: enforceMonophonic(out), changed };
}

/** A track is one voice: a note ends where the next one starts. */
export function enforceMonophonic(notes) {
  const out = notes.map(clone).sort((a, b) => a.start - b.start);
  for (let i = 0; i + 1 < out.length; i++) {
    const end = out[i].start + out[i].dur;
    if (end > out[i + 1].start) out[i].dur = Math.max(0, out[i + 1].start - out[i].start);
  }
  return out.filter((n) => n.dur > 0);
}

export function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
}

/** Median pitch (duration weighted, roughly) of a note list. */
export function register(notes) {
  return median(notes.map((n) => n.midi));
}
