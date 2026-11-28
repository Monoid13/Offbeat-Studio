// Demo takes so the app can be tried without a microphone: three "people" singing parts of a
// public-domain tune, each out of sync, one in the wrong key, one at a different tempo.

function sing(melody, sr, { bpm = 100, cents = 0, lead = 0.3, seed = 1, bright = 0.5, noise = 0.004 } = {}) {
  const beat = 60 / bpm;
  const total = lead + melody.reduce((s, [, b]) => s + b * beat, 0) + 0.5;
  const x = new Float32Array(Math.ceil(total * sr));
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  let t = lead, ph = 0;
  for (const [m, b] of melody) {
    const d = b * beat;
    if (m != null) {
      const f = 440 * 2 ** ((m + cents / 100 - 69) / 12);
      const i0 = Math.round(t * sr), n = Math.round((d - 0.04) * sr);
      for (let i = 0; i < n && i0 + i < x.length; i++) {
        const tt = i / sr;
        const env = Math.min(1, tt / 0.03) * Math.min(1, (n - i) / sr / 0.05);
        const ff = f * (1 + 0.003 * Math.sin(2 * Math.PI * 5.3 * tt) * Math.min(1, tt / 0.25));
        ph += (2 * Math.PI * ff) / sr;
        x[i0 + i] += 0.25 * env * (Math.sin(ph) + bright * Math.sin(2 * ph) + bright * 0.4 * Math.sin(3 * ph));
      }
    }
    t += d;
  }
  for (let i = 0; i < x.length; i++) x[i] += noise * (rnd() * 2 - 1);
  return x;
}

const MELODY = [[60, 1], [60, 1], [67, 1], [67, 1], [69, 1], [69, 1], [67, 2],
  [65, 1], [65, 1], [64, 1], [64, 1], [62, 1], [62, 1], [60, 2]];
const HARMONY = [[52, 1], [52, 1], [64, 1], [64, 1], [65, 1], [65, 1], [64, 2],
  [62, 1], [62, 1], [60, 1], [60, 1], [59, 1], [55, 1], [52, 2]];
const BASS = [[48, 2], [48, 2], [53, 2], [48, 2], [53, 2], [48, 2], [43, 2], [48, 2]];

/** Add room noise (pink-ish hiss + fan hum) at `snrDb` relative to the voice. */
function noisy(x, sr, snrDb, seed) {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const n = new Float32Array(x.length);
  let b0 = 0, b1 = 0;
  for (let i = 0; i < n.length; i++) {
    const w = rnd() * 2 - 1;
    b0 = 0.99 * b0 + 0.1 * w; b1 = 0.8 * b1 + 0.5 * w;
    n[i] = b0 + b1 + 0.3 * w + 0.6 * Math.sin((2 * Math.PI * 100 * i) / sr);
  }
  let ve = 0, vc = 0, ne = 0;
  for (let i = 0; i < x.length; i++) { if (Math.abs(x[i]) > 1e-3) { ve += x[i] * x[i]; vc++; } ne += n[i] * n[i]; }
  const g = Math.sqrt(ve / vc) * 10 ** (-snrDb / 20) / Math.sqrt(ne / n.length);
  return x.map((v, i) => v + g * n[i]);
}

/** A shouted passage: high, raspy, unsteady and loud. */
function shout(notes, sr, { bpm = 100, lead = 0.3, seed = 11 } = {}) {
  const beat = 60 / bpm;
  const x = new Float32Array(Math.ceil((lead + notes.reduce((a, [, b]) => a + b * beat, 0) + 0.5) * sr));
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  let t = lead, ph = 0, walk = 0, lp = 0;
  for (const [m, b] of notes) {
    const d = b * beat, i0 = Math.round(t * sr), n = Math.round((d - 0.05) * sr);
    for (let i = 0; i < n && i0 + i < x.length; i++) {
      const tt = i / sr;
      walk = 0.999 * walk + (rnd() - 0.5) * 0.02;
      ph += (2 * Math.PI * 440 * 2 ** ((m + walk * 6 - 69) / 12)) / sr;
      lp = 0.6 * lp + 0.4 * (rnd() * 2 - 1);
      const env = Math.min(1, tt / 0.01) * Math.min(1, (n - i) / sr / 0.03);
      x[i0 + i] += 0.3 * env * (0.6 * (Math.sin(ph) + 0.7 * Math.sin(2 * ph) + 0.4 * Math.sin(3 * ph)) + 1.6 * lp);
    }
    t += d;
  }
  return x;
}

export function demoTakes(sr = 44100) {
  return [
    { name: 'Demo: melody', samples: sing(MELODY, sr, { bpm: 100, cents: -20, seed: 3 }) },
    // sung a semitone sharp, started 1.4 s late, in a noisy room (noise louder than the voice)
    { name: 'Demo: harmony (wrong key, late, noisy room)',
      samples: noisy(sing(HARMONY.map(([m, b]) => [m + 1, b]), sr, { bpm: 100, lead: 1.7, seed: 5, bright: 0.3, noise: 0 }), sr, -2, 17) },
    // hummed at a slower tempo
    { name: 'Demo: bass (slower)', samples: sing(BASS, sr, { bpm: 80, lead: 0.6, seed: 7, bright: 0.7 }) },
    // someone shouting along, way too high
    { name: 'Demo: shouting along', samples: shout([[79, 2], [81, 2], [79, 2], [77, 1], [76, 1], [74, 2], [72, 2]], sr, { lead: 0.5 }) },
  ];
}
