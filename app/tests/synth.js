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
