import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fft } from '../engine/dsp.js';
import { trackPitch } from '../engine/pitch.js';
import { analyzeRecording } from '../engine/notes.js';
import { estimateKey, pcHistogram, isAllowed, chordName } from '../engine/theory.js';
import { snapToKey, quantize, transformTrack } from '../engine/actions.js';
import { estimateBeat } from '../engine/score.js';
import { resolveClashes, verifyAllowed } from '../engine/resolve.js';
import { arrange } from '../engine/arrange.js';
import { renderArrangement } from '../engine/render.js';
import { encodeWav, encodeMidi } from '../engine/files.js';
import { sing, rng, TWINKLE, TWINKLE_HARMONY, transposeMelody } from './synth.js';

const SR = 16000;

test('fft matches a naive DFT', () => {
  const r = rng(3);
  const n = 64;
  const x = Array.from({ length: n }, () => r() - 0.5);
  const re = Float64Array.from(x), im = new Float64Array(n);
  fft(re, im);
  for (const k of [0, 1, 5, 31]) {
    let sr = 0, si = 0;
    for (let j = 0; j < n; j++) { sr += x[j] * Math.cos((-2 * Math.PI * k * j) / n); si += x[j] * Math.sin((-2 * Math.PI * k * j) / n); }
    assert.ok(Math.abs(re[k] - sr) < 1e-9 && Math.abs(im[k] - si) < 1e-9);
  }
  fft(re, im, true);
  for (let j = 0; j < n; j++) assert.ok(Math.abs(re[j] - x[j]) < 1e-9);
});

test('pitch tracker finds the fundamental of harmonic tones', () => {
  for (const f of [98, 220, 440, 880]) {
    const x = new Float32Array(SR);
    for (let i = 0; i < SR; i++) {
      const p = (2 * Math.PI * f * i) / SR;
      x[i] = 0.3 * (Math.sin(p) + 0.6 * Math.sin(2 * p) + 0.3 * Math.sin(3 * p));
    }
    const c = trackPitch(x, SR);
    const voiced = [...c.f0].filter((v) => v > 0);
    assert.ok(voiced.length > 0.8 * c.f0.length, `voiced ${f}`);
    const med = voiced.sort((a, b) => a - b)[voiced.length >> 1];
    assert.ok(Math.abs(med - f) / f < 0.01, `${f} Hz -> ${med}`);
  }
});

test('melody is turned into the right notes, tuning error removed', () => {
  const x = sing(TWINKLE, { cents: -30, seed: 2 });
  const a = analyzeRecording(x, SR, 0);
  assert.equal(a.notes.length, TWINKLE.length);
  assert.deepEqual(a.notes.map((n) => n.midi), TWINKLE.map(([m]) => m));
  assert.ok(Math.abs(a.tuning * 100 + 30) < 6, `tuning ${a.tuning * 100} cents`);
  assert.ok(Math.abs(a.notes[0].start - 0.2) < 0.03);
});

test('works at 44.1 kHz with noise', () => {
  const x = sing(TWINKLE, { sr: 44100, noise: 0.02, seed: 5 });
  const a = analyzeRecording(x, 44100, 0);
  assert.deepEqual(a.notes.map((n) => n.midi), TWINKLE.map(([m]) => m));
});

test('key finding and chord tables', () => {
  const notes = TWINKLE.map(([m, b], i) => ({ midi: m, dur: b, start: i }));
  assert.equal(estimateKey(pcHistogram(notes)).name, 'C major');
  assert.ok(isAllowed([60, 64, 67], 'strict'));
  assert.ok(isAllowed([60, 64], 'strict'));        // subset of a chord
  assert.ok(!isAllowed([60, 61], 'balanced'));      // minor 2nd
  assert.ok(isAllowed([60, 61], 'rich'));           // ...only as part of a maj7 (C#maj7)
  assert.ok(!isAllowed([60, 66], 'strict'));        // tritone
  assert.ok(!isAllowed([60, 62], 'strict'));
  assert.ok(isAllowed([60, 62], 'balanced'));       // sus2
  assert.ok(!isAllowed([60, 64, 71], 'balanced'));
  assert.ok(isAllowed([60, 64, 71], 'rich'));       // maj7
  assert.equal(chordName([57, 60, 64]), 'A minor');
});

test('snap to key moves only off-key notes, by one semitone', () => {
  const key = { tonic: 0, mode: 'major' };
  const notes = [61, 62, 66, 70].map((m, i) => ({ midi: m, fine: m + (i === 0 ? 0.3 : -0.2), start: i, dur: 1 }));
  const { notes: out, changed } = snapToKey(notes, key);
  assert.equal(changed, 3);
  assert.deepEqual(out.map((n) => n.midi), [62, 62, 65, 69]);
});

test('quantize never reorders notes', () => {
  const r = rng(9);
  let t = 0;
  const notes = Array.from({ length: 50 }, (_, i) => { t += 0.09 + r() * 0.3; return { id: i, start: t, dur: 0.1, midi: 60 }; });
  const { notes: q } = quantize(notes, 0.25, 0, 1);
  assert.deepEqual(q.map((n) => n.id), notes.map((n) => n.id));
  for (let i = 1; i < q.length; i++) assert.ok(q[i].start >= q[i - 1].start + q[i - 1].dur - 1e-9);
});

test('beat estimation', () => {
  const notes = Array.from({ length: 32 }, (_, i) => ({ start: i * 0.6, dur: 0.4, vel: 1 }));
  const b = estimateBeat(notes);
  assert.ok(Math.abs(b - 0.6) < 0.02 || Math.abs(b - 0.3) < 0.02, `beat ${b}`);
});

test('GUARANTEE: resolver output is always allowed and never adds notes (random stress)', () => {
  for (const palette of ['strict', 'balanced', 'rich']) {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const input = [];
      for (let tr = 0; tr < 1 + (seed % 5); tr++) {
        let t = r() * 2;
        for (let k = 0; k < 30; k++) {
          const dur = 0.05 + r() * 1.5;
          input.push({ id: `${tr}:${k}`, track: tr, start: t, dur, midi: 40 + Math.floor(r() * 40), vel: 0.3 + r() * 0.7 });
          t += dur + (r() < 0.3 ? r() : 0);
        }
      }
      const { notes } = resolveClashes(input, { palette });
      assert.ok(verifyAllowed(notes, palette), `palette ${palette} seed ${seed}`);
      const byId = new Map(input.map((n) => [n.id, n]));
      assert.ok(notes.length <= input.length);
      for (const n of notes) {
        const o = byId.get(n.id);
        assert.ok(o, 'note came from the input');
        assert.equal(n.midi, o.midi);
        assert.equal(n.start, o.start);
        assert.ok(n.dur <= o.dur + 1e-12, 'only ever shortened');
      }
    }
  }
});

function trackFrom(mel, id, opts) {
  const a = analyzeRecording(sing(mel, { seed: id + 1, ...opts }), SR, id);
  return { ...a, name: `t${id}` };
}

test('judge transposes a harmony recorded in the wrong key back into place', () => {
  const lead = trackFrom(TWINKLE, 0);
  const harm = trackFrom(transposeMelody(TWINKLE_HARMONY, 1), 1);   // sung a semitone sharp
  const res = arrange([lead, harm], { palette: 'balanced' });
  assert.equal(res.key.name, 'C major');
  const h = res.tracks.find((t) => t.id === 1);
  assert.equal(((h.transpose % 12) + 12) % 12, 11, `transpose ${h.transpose}`);
  assert.ok(Math.abs(h.shift - res.tracks[0].shift) < 0.05, 'kept in sync');
  assert.equal(h.dropped, 0);
  assert.ok(res.stats.after.harmony > 0.6);
  assert.equal(res.stats.after.allowedFraction, 1);
});

test('judge lines up a harmony that started late and was sung slower', () => {
  const lead = trackFrom(TWINKLE, 0, { bpm: 100 });
  const harm = trackFrom(TWINKLE_HARMONY, 1, { bpm: 75, lead: 2.0 });  // late + slower
  const res = arrange([lead, harm], {});
  const h = res.tracks.find((t) => t.id === 1);
  assert.ok(Math.abs(h.dilate - 0.75) < 0.04, `dilate ${h.dilate}`);
  const leadFirst = res.notes.find((n) => n.track === 0).start;
  const harmFirst = res.notes.find((n) => n.track === 1).start;
  assert.ok(Math.abs(leadFirst - harmFirst) < 0.06, `starts ${leadFirst} vs ${harmFirst}`);
  assert.ok(res.stats.after.togetherSeconds > 4);
});

test('GUARANTEE holds end-to-end for clashing / random recordings', () => {
  const r = rng(11);
  const randomMel = () => Array.from({ length: 16 }, () => [48 + Math.floor(r() * 30), 0.5 + Math.floor(r() * 3) * 0.5]);
  for (let k = 0; k < 4; k++) {
    const tracks = [0, 1, 2].map((id) => trackFrom(randomMel(), id, { bpm: 80 + r() * 60 }));
    for (const palette of ['strict', 'balanced']) {
      const res = arrange(tracks, { palette });
      assert.ok(verifyAllowed(res.notes, palette));
      const inputIds = new Set(tracks.flatMap((t) => t.notes.map((n) => n.id)));
      assert.ok(res.notes.every((n) => inputIds.has(n.id)), 'no invented notes');
      assert.ok(res.notes.length <= inputIds.size);
    }
  }
});

test('edge cases: silence, noise, single track', () => {
  const silent = analyzeRecording(new Float32Array(SR * 2), SR, 0);
  const r = rng(4);
  const noise = analyzeRecording(Float32Array.from({ length: SR * 2 }, () => r() - 0.5), SR, 1);
  const res = arrange([{ ...silent, name: 's' }, { ...noise, name: 'n' }]);
  if (res.empty) assert.match(res.message, /No pitched notes/);
  else assert.ok(verifyAllowed(res.notes, 'balanced'));
  const one = arrange([trackFrom(TWINKLE, 0)]);
  assert.equal(one.notes.length, TWINKLE.length);
  assert.equal(arrange([]).empty, true);
});

test('render is non-silent, never clips, and file encoders are valid', () => {
  const lead = trackFrom(TWINKLE, 0);
  const harm = trackFrom(TWINKLE_HARMONY, 1);
  const res = arrange([lead, harm]);
  const srcs = { 0: { samples: sing(TWINKLE, { seed: 1 }), sr: SR }, 1: { samples: sing(TWINKLE_HARMONY, { seed: 2 }), sr: SR } };
  for (const mode of ['synth', 'voice', 'both']) {
    const out = renderArrangement(res, { mode, sources: srcs, sr: 22050 });
    let peak = 0, energy = 0;
    for (const ch of [out.left, out.right]) for (const v of ch) { peak = Math.max(peak, Math.abs(v)); energy += v * v; }
    assert.ok(peak <= 0.9 && peak > 0.5, `${mode} peak ${peak}`);
    assert.ok(Number.isFinite(energy) && energy > 0);
  }
  const out = renderArrangement(res, { sr: 8000 });
  const wav = encodeWav([out.left, out.right], 8000);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(wav.length, 44 + out.left.length * 4);
  const mid = encodeMidi(res);
  assert.equal(String.fromCharCode(...mid.slice(0, 4)), 'MThd');
  assert.equal(mid[11], 3); // tempo track + 2 tracks
});

test('voice render places the re-pitched note at the target pitch', () => {
  const src = sing([[60, 4]], { bpm: 60, vibrato: 0 });
  const a = analyzeRecording(src, SR, 0);
  const n = { ...transformTrack(a.notes, { transpose: 4 })[0], track: 0 };
  const out = renderArrangement({ notes: [n], tracks: [{ id: 0 }] }, { mode: 'voice', sources: { 0: { samples: src, sr: SR } }, sr: SR, reverb: 0 });
  const seg = out.left.slice(Math.round((n.start + 0.5) * SR), Math.round((n.start + 2.5) * SR));
  const c = trackPitch(seg, SR);
  const v = [...c.midi].filter((m) => !Number.isNaN(m)).sort((x, y) => x - y);
  assert.ok(Math.abs(v[v.length >> 1] - 64) < 0.3, `pitch ${v[v.length >> 1]}`);
});

test('rhythm: tempo, grid, feel and bar are found, and every step is explained with numbers', async () => {
  const { analyzeRhythm } = await import('../engine/rhythm.js');
  // 4/4 at 120 bpm: long accented note on each downbeat, quarter notes otherwise
  const notes = [];
  for (let bar = 0; bar < 8; bar++) for (let b = 0; b < 4; b++) {
    notes.push({ start: 0.5 + (bar * 4 + b) * 0.5, dur: b === 0 ? 0.45 : 0.2, vel: b === 0 ? 1 : 0.6, midi: 60 });
  }
  const r = analyzeRhythm(notes);
  assert.ok(Math.abs(r.bpm - 120) < 3, `bpm ${r.bpm}`);
  assert.equal(r.meter, 4);
  assert.equal(r.sub, 2);
  assert.ok(Math.abs(r.barStart - 0.5) < 0.02, `bar starts ${r.barStart}`);
  // waltz: 3/4 with accent every 3 beats, and triplet-feel pickups
  const waltz = [];
  for (let bar = 0; bar < 10; bar++) for (let b = 0; b < 3; b++) {
    waltz.push({ start: 1 + (bar * 3 + b) * 0.6, dur: b === 0 ? 0.55 : 0.18, vel: b === 0 ? 1 : 0.5, midi: 60 });
    if (b === 2) waltz.push({ start: 1 + (bar * 3 + b) * 0.6 + 0.4, dur: 0.15, vel: 0.5, midi: 62 });
  }
  const w = analyzeRhythm(waltz);
  assert.equal(w.meter, 3);
  assert.equal(w.sub, 3);

  const lead = trackFrom(TWINKLE, 0);
  const harm = trackFrom(TWINKLE_HARMONY, 1, { bpm: 75, lead: 2.0 });
  const res = arrange([lead, harm]);
  assert.ok(res.grid && res.grid.meter === 4);
  const text = res.rhythm.steps.map((s) => `${s.title} ${s.text} ${(s.details ?? []).join(' ')}`).join('\n');
  for (const must of ['100 BPM', '600 ms', 'Bar 1 starts', 'Speeds tried', 'Start positions tried', 'Tighten to the grid', 'Result']) {
    assert.ok(text.includes(must), `explanation mentions "${must}"`);
  }
  assert.ok(Math.abs(res.grid.barStart - res.notes.find((n) => n.track === 0).start) < 0.1, 'bar 1 starts with the first note');
});
