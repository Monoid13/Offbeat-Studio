import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeRecording } from '../engine/notes.js';
import { arrange } from '../engine/arrange.js';
import { tidyTrack } from '../engine/tidy.js';
import { verifyAllowed } from '../engine/resolve.js';
import { renderArrangement } from '../engine/render.js';
import { highpass } from '../engine/dsp.js';
import { scalePcs } from '../engine/theory.js';
import { sing, scream, concat, rng, TWINKLE, TWINKLE_HARMONY } from './synth.js';

const SR = 16000;
const target = TWINKLE.map(([m]) => m);

function voiceRms(x) {
  let e = 0, c = 0;
  for (const v of x) if (Math.abs(v) > 1e-3) { e += v * v; c++; }
  return Math.sqrt(e / c);
}

function addNoise(clean, kind, snrDb, seed = 7, sr = SR) {
  const r = rng(seed);
  const n = new Float32Array(clean.length);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n.length; i++) {
    const w = r() * 2 - 1;
    if (kind === 'white') n[i] = w;
    else { // pink noise plus 50 Hz mains hum and its 3rd harmonic
      b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0527;
      n[i] = b0 + b1 + b2 + w * 0.1848 + 2 * Math.sin((2 * Math.PI * 50 * i) / sr) + Math.sin((2 * Math.PI * 150 * i) / sr);
    }
  }
  const nr = Math.sqrt(n.reduce((a, v) => a + v * v, 0) / n.length);
  const g = (voiceRms(clean) * 10 ** (-snrDb / 20)) / nr;
  return clean.map((v, i) => v + g * n[i]);
}

test('noise LOUDER than the singer (white, -3 dB): notes still exact', () => {
  const x = addNoise(sing(TWINKLE, { noise: 0, seed: 2 }), 'white', -3);
  assert.equal(analyzeRecording(x, SR, 0, { denoise: false }).notes.length, 0, 'without denoising nothing is heard');
  const a = analyzeRecording(x, SR, 0);
  assert.deepEqual(a.notes.map((n) => n.midi), target);
  assert.ok(a.noise.removedDb > 3, `removed ${a.noise.removedDb} dB`);
});

test('pink noise + mains hum 6 dB louder than the singer: notes still exact', () => {
  const x = addNoise(sing(TWINKLE, { noise: 0, seed: 2 }), 'pink', -6);
  const a = analyzeRecording(x, SR, 0);
  assert.deepEqual(a.notes.map((n) => n.midi), target);
});

test('cleaned voice is much closer to the real voice than the noisy input', () => {
  const clean = sing(TWINKLE, { noise: 0, seed: 2 });
  const x = addNoise(clean, 'white', -3);
  const ref = highpass(clean, SR, 55);
  const snr = (y) => {
    let num = 0, den = 0;
    for (let i = 0; i < y.length; i++) { num += y[i] * ref[i]; den += y[i] * y[i]; }
    const a = num / den;
    let s = 0, e = 0;
    for (let i = 0; i < y.length; i++) { s += ref[i] ** 2; e += (ref[i] - a * y[i]) ** 2; }
    return 10 * Math.log10(s / e);
  };
  const before = snr(highpass(x, SR, 55));
  const after = snr(analyzeRecording(x, SR, 0).cleaned);
  assert.ok(after - before > 8, `before ${before.toFixed(1)} dB, after ${after.toFixed(1)} dB`);
});

test('a clean recording passes through the noise remover almost untouched', () => {
  const clean = sing(TWINKLE, { noise: 0.001, seed: 2 });
  const a = analyzeRecording(clean, SR, 0);
  assert.deepEqual(a.notes.map((n) => n.midi), target);
  assert.ok(a.noise.removedDb < 2, `removed ${a.noise.removedDb} dB from a clean take`);
});

const SCREAM = [[84, 1], [86, 1], [88, 2], [86, 1], [84, 2]];
const screamTake = () => concat(sing(TWINKLE.slice(0, 7)), scream(SCREAM), sing(TWINKLE.slice(7)));

test('screamed notes are detected as harsh, normal singing is not', () => {
  const a = analyzeRecording(screamTake(), SR, 0);
  const sung = a.notes.filter((n) => n.start < 5.2 || n.start > 10);
  const screamed = a.notes.filter((n) => n.start > 5.4 && n.start < 9.8);
  assert.ok(screamed.length > 0);
  assert.ok(screamed.every((n) => n.harsh), 'all screamed notes flagged');
  assert.ok(sung.every((n) => !n.harsh), 'no sung note flagged');
  assert.deepEqual(sung.map((n) => n.midi), target);
});

test('tidy: screams are folded into range, softened, and junk removed', () => {
  const a = analyzeRecording(screamTake(), SR, 0);
  const { notes, report } = tidyTrack(a.notes);
  assert.ok(report.dropped > 0);
  assert.ok(notes.every((n) => n.midi >= 40 && n.midi <= 84));
  const med = notes.filter((n) => !n.harsh).map((n) => n.vel).sort()[0];
  for (const n of notes.filter((x) => x.harsh)) assert.ok(n.vel <= Math.max(med, 0.8));
  for (let i = 1; i < notes.length; i++) assert.ok(Math.abs(notes[i].midi - notes[i - 1].midi) <= 12);
  assert.ok(notes.length <= a.notes.length, 'never more notes than were sung');
});

test('screaming + random singing still give a guaranteed-good, clean-sounding merge', () => {
  const r = rng(21);
  const randomSinging = Array.from({ length: 24 }, () => [45 + Math.floor(r() * 40), [0.5, 1, 1.5, 0.75][Math.floor(r() * 4)]]);
  const takes = [
    { samples: screamTake(), id: 0 },
    { samples: sing(randomSinging, { seed: 4, bpm: 70 + r() * 80 }), id: 1 },
    { samples: addNoise(sing(TWINKLE_HARMONY, { seed: 5, noise: 0 }), 'white', -2), id: 2 },
  ];
  const tracks = takes.map((t) => ({ ...analyzeRecording(t.samples, SR, t.id), name: `t${t.id}` }));
  for (const palette of ['strict', 'balanced']) {
    const res = arrange(tracks, { palette });
    assert.ok(verifyAllowed(res.notes, palette), 'every moment is an allowed chord');
    const pcs = new Set(scalePcs(res.key));
    assert.ok(res.notes.every((n) => pcs.has(((n.midi % 12) + 12) % 12)), 'every note in key');
    assert.ok(res.notes.every((n) => n.midi >= 40 && n.midi <= 84), 'comfortable register');
    const ids = new Set(tracks.flatMap((t) => t.notes.map((n) => n.id)));
    assert.ok(res.notes.every((n) => ids.has(n.id)), 'no invented notes');
    const messy = res.tracks.find((t) => t.id === 1);
    assert.ok(messy.tidy.messy, 'random singing recognised as messy');
    const sources = Object.fromEntries(takes.map((t, i) => [t.id, { samples: tracks[i].cleaned, sr: SR }]));
    const out = renderArrangement(res, { mode: 'voice', sources, sr: 22050 });
    let peak = 0;
    for (const v of out.left) peak = Math.max(peak, Math.abs(v));
    assert.ok(peak > 0.5 && peak <= 0.9);
  }
});
