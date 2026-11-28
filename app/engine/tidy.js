// Tidy a take before judging: make shouted, screamed or erratic singing usable.
// Like every other action it never invents notes: it merges, drops, shortens, lengthens,
// re-voices by whole octaves, and changes loudness.
//
//   1. merge fragments    one held note chopped into pieces (noise, cracks) becomes one note
//   2. drop junk          very short, rough blips and isolated wild glitches
//   3. fold by octaves    screamed notes far above the take's range, and wild leaps of more
//                         than an octave, are moved by whole octaves (harmony is unchanged)
//   4. even out loudness  shouts are pulled toward the take's normal level
//   5. messy takes        random-sounding takes get legato phrasing, and later light rhythm
//                         tightening in arrange()

import { median } from './dsp.js';
import { estimateKey, keyFit, pcHistogram } from './theory.js';
import { MIN_NOTE_S } from './notes.js';

const LOW = 40, HIGH = 84; // E2 .. C6: a comfortable register for any part

export function tidyTrack(input) {
  const report = { merged: 0, dropped: 0, folded: 0, softened: 0, legato: 0, harsh: 0, messy: false, why: [] };
  if (!input.length) return { notes: [], report };
  let notes = input.map((n) => ({ ...n })).sort((a, b) => a.start - b.start);

  // 1. merge fragments of one held note
  const merged = [];
  for (const n of notes) {
    const p = merged[merged.length - 1];
    const gap = p ? n.start - (p.start + p.dur) : Infinity;
    if (p && p.midi === n.midi && gap < 0.08 && (p.dur < 0.2 || n.dur < 0.2)) {
      const end = n.start + n.dur, srcEnd = n.srcStart + n.srcDur;
      p.dur = end - p.start;
      p.srcDur = srcEnd - p.srcStart;
      p.quality = Math.min(p.quality ?? 1, n.quality ?? 1);
      p.harsh = p.harsh || n.harsh;
      report.merged++;
    } else merged.push(n);
  }
  notes = merged;

  // 2. drop junk: rough blips, and short notes that jump far from both neighbours
  notes = notes.filter((n, i) => {
    const q = n.quality ?? 1;
    const prev = notes[i - 1], next = notes[i + 1];
    const far = (o) => !o || Math.abs(o.midi - n.midi) > 9;
    const glitch = n.dur < 0.25 && far(prev) && far(next) && (prev || next);
    const blip = n.dur < 0.12 && q < 0.6;
    const noise = q < 0.15 && n.dur < 0.4;
    if (glitch || blip || noise) { report.dropped++; return false; }
    return true;
  });
  if (!notes.length) return { notes, report };

  // 3. fold extreme registers and wild leaps by whole octaves
  const center = median(notes.map((n) => n.midi));
  let prev = null;
  for (const n of notes) {
    const orig = n.midi;
    while (n.midi > Math.max(center + 12, LOW + 12) && n.midi - 12 >= LOW) n.midi -= 12;
    while (n.midi < Math.min(center - 12, HIGH - 12) && n.midi + 12 <= HIGH) n.midi += 12;
    if (prev) {
      while (n.midi - prev.midi > 12 && n.midi - 12 >= LOW) n.midi -= 12;
      while (prev.midi - n.midi > 12 && n.midi + 12 <= HIGH) n.midi += 12;
    }
    while (n.midi > HIGH) n.midi -= 12;
    while (n.midi < LOW) n.midi += 12;
    if (n.midi !== orig) {
      n.fine = (n.fine ?? orig) + (n.midi - orig);
      n.folded = true;
      report.folded++;
    }
    prev = n;
  }

  // 4. even out loudness: shouts come down, quiet notes come up a little
  const vMed = median(notes.map((n) => n.vel ?? 0.8));
  for (const n of notes) {
    let v = vMed + ((n.vel ?? 0.8) - vMed) * 0.5;
    if (n.harsh) { v *= 0.8; report.softened++; report.harsh++; }
    n.vel = Math.max(0.4, Math.min(0.95, v));
  }

  // 5. how random does the take sound?
  const key = estimateKey(pcHistogram(notes));
  const fit = keyFit(pcHistogram(notes), key);
  let leaps = 0;
  for (let i = 1; i < notes.length; i++) if (Math.abs(notes[i].midi - notes[i - 1].midi) > 7) leaps++;
  const leapRate = notes.length > 1 ? leaps / (notes.length - 1) : 0;
  const ioi = [];
  for (let i = 1; i < notes.length; i++) ioi.push(notes[i].start - notes[i - 1].start);
  const m = ioi.length ? ioi.reduce((a, b) => a + b, 0) / ioi.length : 0;
  const cv = m > 0 ? Math.sqrt(ioi.reduce((a, b) => a + (b - m) ** 2, 0) / ioi.length) / m : 0;
  const harshShare = notes.filter((n) => n.harsh).reduce((a, n) => a + n.dur, 0) / notes.reduce((a, n) => a + n.dur, 0);
  if (notes.length >= 4) {
    if (fit < 0.8) report.why.push('wanders out of key');
    if (leapRate > 0.25) report.why.push('jumps around a lot');
    if (cv > 0.75) report.why.push('uneven rhythm');
  }
  if (harshShare > 0.3) report.why.push('lots of shouting or rough tone');
  report.messy = report.why.length > 0;

  // messy takes: connect notes into phrases (fill short silences by holding the note longer)
  if (report.messy) {
    for (let i = 0; i + 1 < notes.length; i++) {
      const gap = notes[i + 1].start - (notes[i].start + notes[i].dur);
      if (gap > 0.005 && gap < 0.25) { notes[i].dur += gap; report.legato++; }
    }
  }
  notes = notes.filter((n) => n.dur >= MIN_NOTE_S * 0.75);
  return { notes, report, stats: { keyFit: fit, leapRate, rhythmCv: cv, harshShare } };
}

/** A beat grid for takes whose tempo can't be found: the typical gap between notes. */
export function fallbackBeat(notes) {
  if (notes.length < 4) return null;
  const ioi = [];
  for (let i = 1; i < notes.length; i++) ioi.push(notes[i].start - notes[i - 1].start);
  const m = median(ioi);
  let b = m;
  while (b < 0.3) b *= 2;
  while (b > 0.9) b /= 2;
  return b;
}
