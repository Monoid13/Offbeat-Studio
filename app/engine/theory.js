// Music theory tables: keys, scales, interval quality and the "good chord" lists.

export const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

// Krumhansl-Kessler key profiles
const KK = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};

/** How pleasant each harmonic interval (in semitones mod 12) sounds, -1..1. */
export const INTERVAL_SCORE = [
  1.0,   // unison / octave
  -1.0,  // minor 2nd
  -0.35, // major 2nd
  0.8,   // minor 3rd
  0.85,  // major 3rd
  0.55,  // perfect 4th
  -0.6,  // tritone
  0.9,   // perfect 5th
  0.7,   // minor 6th
  0.75,  // major 6th
  -0.3,  // minor 7th
  -0.9,  // major 7th
];

export const INTERVAL_NAMES = ['unison/octave', 'minor 2nd', 'major 2nd', 'minor 3rd', 'major 3rd',
  'perfect 4th', 'tritone', 'perfect 5th', 'minor 6th', 'major 6th', 'minor 7th', 'major 7th'];

/** Chord templates (pitch classes relative to the root). Each palette includes the previous one. */
const CHORDS = {
  strict: {
    'power (5)': [0, 7],
    major: [0, 4, 7],
    minor: [0, 3, 7],
  },
  balanced: {
    sus4: [0, 5, 7],
    sus2: [0, 2, 7],
    '6': [0, 4, 7, 9],
    m7: [0, 3, 7, 10],
    '7': [0, 4, 7, 10],
  },
  rich: {
    maj7: [0, 4, 7, 11],
    add9: [0, 2, 4, 7],
    m9: [0, 2, 3, 7, 10],
    '9': [0, 2, 4, 7, 10],
    m7b5: [0, 3, 6, 10],
  },
};

export const PALETTES = ['strict', 'balanced', 'rich'];

export function chordList(palette = 'balanced') {
  const out = {};
  for (const p of PALETTES) {
    Object.assign(out, CHORDS[p]);
    if (p === palette) break;
  }
  return out;
}

const maskOf = (pcs) => pcs.reduce((m, p) => m | (1 << (((p % 12) + 12) % 12)), 0);

const allowedCache = new Map();
/** 4096-entry table: is this pitch-class set part of an allowed chord? */
export function allowedTable(palette = 'balanced') {
  if (allowedCache.has(palette)) return allowedCache.get(palette);
  const table = new Uint8Array(4096);
  const names = new Array(4096).fill(null);
  table[0] = 1;
  const chords = Object.entries(chordList(palette));
  for (const [name, tpl] of chords) {
    for (let root = 0; root < 12; root++) {
      const full = maskOf(tpl.map((p) => p + root));
      if (!names[full]) names[full] = `${NOTE_NAMES[root]} ${name}`;
    }
  }
  for (const [name, tpl] of chords) {
    for (let root = 0; root < 12; root++) {
      const full = maskOf(tpl.map((p) => p + root));
      // every subset of an allowed chord is allowed
      for (let sub = full; sub; sub = (sub - 1) & full) {
        table[sub] = 1;
        if (!names[sub]) names[sub] = `${NOTE_NAMES[root]} ${name} (partial)`;
      }
    }
  }
  for (let m = 1; m < 4096; m++) if ((m & (m - 1)) === 0) table[m] = 1; // single notes always fine
  const res = { table, names };
  allowedCache.set(palette, res);
  return res;
}

export const pcMask = maskOf;

export function isAllowed(midiNotes, palette = 'balanced') {
  return allowedTable(palette).table[maskOf(midiNotes)] === 1;
}

export function chordName(midiNotes, palette = 'rich') {
  const mask = maskOf(midiNotes);
  return allowedTable(palette).names[mask];
}

/** Duration-weighted pitch-class histogram. `pitchOf` picks which pitch to use. */
export function pcHistogram(notes, pitchOf = (n) => n.midi, shift = 0) {
  const h = new Float64Array(12);
  for (const n of notes) h[(((Math.round(pitchOf(n)) + shift) % 12) + 12) % 12] += n.dur * (n.vel ?? 1);
  return h;
}

function corr(a, b) {
  const ma = a.reduce((s, v) => s + v, 0) / a.length;
  const mb = b.reduce((s, v) => s + v, 0) / b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Krumhansl-Schmuckler key finding. Returns { tonic, mode, name, confidence }. */
export function estimateKey(hist) {
  let best = { tonic: 0, mode: 'major', confidence: -2 };
  for (const mode of ['major', 'minor']) {
    for (let t = 0; t < 12; t++) {
      const prof = KK[mode].map((_, i) => KK[mode][(i - t + 12) % 12]);
      const c = corr(hist, prof);
      if (c > best.confidence) best = { tonic: t, mode, confidence: c };
    }
  }
  best.name = keyName(best);
  return best;
}

export const keyName = (k) => `${NOTE_NAMES[k.tonic]} ${k.mode}`;

export function scalePcs(key) {
  return SCALES[key.mode].map((p) => (p + key.tonic) % 12);
}

/** Fraction of (weighted) duration that lies inside the key's scale. */
export function keyFit(hist, key) {
  const pcs = new Set(scalePcs(key));
  let inK = 0, tot = 0;
  for (let i = 0; i < 12; i++) { tot += hist[i]; if (pcs.has(i)) inK += hist[i]; }
  return tot ? inK / tot : 1;
}

export function parseKey(str) {
  if (!str || str === 'auto') return null;
  const [n, mode] = str.split(' ');
  const tonic = NOTE_NAMES.indexOf(n);
  if (tonic < 0 || !SCALES[mode]) return null;
  return { tonic, mode, name: str, confidence: 1 };
}

export const ALL_KEYS = ['major', 'minor'].flatMap((m) => NOTE_NAMES.map((n) => `${n} ${m}`));
