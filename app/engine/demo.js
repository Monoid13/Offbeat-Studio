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

export function demoTakes(sr = 44100) {
  return [
    { name: 'Demo: melody', samples: sing(MELODY, sr, { bpm: 100, cents: -20, seed: 3 }) },
    // sung a semitone sharp and started 1.4 s late
    { name: 'Demo: harmony (wrong key, late)', samples: sing(HARMONY.map(([m, b]) => [m + 1, b]), sr, { bpm: 100, lead: 1.7, seed: 5, bright: 0.3 }) },
    // hummed at a slower tempo
    { name: 'Demo: bass (slower)', samples: sing(BASS, sr, { bpm: 80, lead: 0.6, seed: 7, bright: 0.7 }) },
  ];
}
