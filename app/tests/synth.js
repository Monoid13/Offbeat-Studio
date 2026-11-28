// Test signals: "sung" melodies with harmonics, vibrato, noise and tuning errors.

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/**
 * melody: [[midi, beats], ...] (midi null = rest). Returns Float32Array.
 */
export function sing(melody, { sr = 16000, bpm = 100, cents = 0, vibrato = 0.25, noise = 0.003,
  lead = 0.2, seed = 1, gap = 0.03 } = {}) {
  const beat = 60 / bpm;
  const total = lead + melody.reduce((s, [, b]) => s + b * beat, 0) + 0.3;
  const x = new Float32Array(Math.ceil(total * sr));
  const r = rng(seed);
  let t = lead;
  let phase = 0;
  for (const [m, b] of melody) {
    const d = b * beat;
    if (m != null) {
      const f = 440 * 2 ** ((m + cents / 100 - 69) / 12);
      const i0 = Math.round(t * sr), n = Math.round((d - gap) * sr);
      for (let i = 0; i < n && i0 + i < x.length; i++) {
        const tt = i / sr;
        const env = Math.min(1, tt / 0.02) * Math.min(1, (n - i) / sr / 0.03);
        const ff = f * (1 + (vibrato / 100) * Math.sin(2 * Math.PI * 5.5 * tt) * Math.min(1, tt / 0.2));
        phase += (2 * Math.PI * ff) / sr;
        x[i0 + i] += 0.3 * env * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
      }
    }
    t += d;
  }
  for (let i = 0; i < x.length; i++) x[i] += noise * (r() * 2 - 1);
  return x;
}

export const TWINKLE = [[60, 1], [60, 1], [67, 1], [67, 1], [69, 1], [69, 1], [67, 2],
  [65, 1], [65, 1], [64, 1], [64, 1], [62, 1], [62, 1], [60, 2]];

// a harmony line under TWINKLE, in thirds/sixths (C major)
export const TWINKLE_HARMONY = [[52, 1], [52, 1], [64, 1], [64, 1], [65, 1], [65, 1], [64, 2],
  [62, 1], [62, 1], [60, 1], [60, 1], [59, 1], [55, 1], [52, 2]];

export const transposeMelody = (mel, t) => mel.map(([m, b]) => [m == null ? null : m + t, b]);

/** A shouted / screamed passage: very high, rough (lots of noise in the tone), unsteady, loud. */
export function scream(notes, { sr = 16000, bpm = 100, lead = 0.2, seed = 9, roughness = 0.8, loud = 2.5 } = {}) {
  const beat = 60 / bpm;
  const total = lead + notes.reduce((s, [, b]) => s + b * beat, 0) + 0.3;
  const x = new Float32Array(Math.ceil(total * sr));
  const r = rng(seed);
  let t = lead, ph = 0, walk = 0, lp = 0;
  for (const [m, b] of notes) {
    const d = b * beat;
    const i0 = Math.round(t * sr), n = Math.round((d - 0.03) * sr);
    for (let i = 0; i < n && i0 + i < x.length; i++) {
      const tt = i / sr;
      walk += (r() - 0.5) * 0.02; walk *= 0.999;               // unsteady pitch
      const f = 440 * 2 ** ((m + walk * 6 - 69) / 12);
      ph += (2 * Math.PI * f) / sr;
      const env = Math.min(1, tt / 0.01) * Math.min(1, (n - i) / sr / 0.02);
      lp = 0.6 * lp + 0.4 * (r() * 2 - 1);                       // raspy noise
      const tone = Math.sin(ph) + 0.7 * Math.sin(2 * ph) + 0.5 * Math.sin(3 * ph) + 0.3 * Math.sin(5 * ph);
      x[i0 + i] += 0.12 * loud * env * ((1 - roughness * 0.5) * tone + roughness * 2.2 * lp * (0.6 + 0.4 * Math.sin(ph)));
    }
    t += d;
  }
  return x;
}

export function concat(...parts) {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
