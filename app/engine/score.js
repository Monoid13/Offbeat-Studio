// Scoring how good notes sound together, plus simple tempo estimation.

import { INTERVAL_SCORE, allowedTable, pcMask } from './theory.js';

const end = (n) => n.start + n.dur;

/**
 * Pairwise harmonic quality between two note lists (each sorted by start).
 * Returns { score (-1..1, overlap-weighted), overlap (seconds of simultaneous notes) }.
 */
export function harmonicScore(A, B) {
  let num = 0, den = 0;
  let j0 = 0;
  for (const a of A) {
    while (j0 < B.length && end(B[j0]) <= a.start) j0++;
    for (let j = j0; j < B.length && B[j].start < end(a); j++) {
      const b = B[j];
      const ov = Math.min(end(a), end(b)) - Math.max(a.start, b.start);
      if (ov <= 0) continue;
      const iv = Math.abs(a.midi - b.midi);
      let s = INTERVAL_SCORE[iv % 12];
      // crowded low register: thirds and seconds below ~E3 sound muddy
      if (Math.min(a.midi, b.midi) < 52 && iv < 7 && iv % 12 !== 0) s -= 0.3;
      const w = ov * Math.min(a.vel ?? 1, b.vel ?? 1);
      num += s * w;
      den += w;
    }
  }
  return { score: den ? num / den : 0, overlap: den };
}

/** Fraction of B's onsets that land within `tol` seconds of an onset in A. */
export function rhythmScore(A, B, tol = 0.05) {
  if (!A.length || !B.length) return 0;
  const on = A.map((n) => n.start);
  let hit = 0, cnt = 0, i = 0;
  const lo = A[0].start, hi = end(A[A.length - 1]);
  for (const b of B) {
    if (b.start < lo || b.start > hi) continue;
    cnt++;
    while (i + 1 < on.length && on[i + 1] <= b.start) i++;
    const d = Math.min(Math.abs(on[i] - b.start), i + 1 < on.length ? Math.abs(on[i + 1] - b.start) : Infinity);
    if (d <= tol) hit++;
  }
  return cnt ? hit / cnt : 0;
}

/** Split all notes into time slices between note boundaries. */
export function slices(notes) {
  const ts = new Set();
  for (const n of notes) { ts.add(n.start); ts.add(end(n)); }
  const times = [...ts].sort((a, b) => a - b);
  const sorted = [...notes].sort((a, b) => a.start - b.start);
  const out = [];
  let k = 0;
  const active = [];
  for (let i = 0; i + 1 < times.length; i++) {
    const t0 = times[i], t1 = times[i + 1];
    if (t1 - t0 < 1e-6) continue; // floating-point slivers are inaudible
    while (k < sorted.length && sorted[k].start <= t0) active.push(sorted[k++]);
    for (let a = active.length - 1; a >= 0; a--) if (end(active[a]) <= t0) active.splice(a, 1);
    const sounding = active.filter((n) => n.start <= t0 && end(n) >= t1);
    if (sounding.length) out.push({ t0, t1, notes: sounding });
  }
  return out;
}

/** Overall statistics for a finished arrangement. */
export function arrangementStats(notes, palette) {
  const { table } = allowedTable(palette);
  let good = 0, total = 0, multi = 0;
  for (const s of slices(notes)) {
    const d = s.t1 - s.t0;
    total += d;
    if (s.notes.length > 1) multi += d;
    if (table[pcMask(s.notes.map((n) => n.midi))]) good += d;
  }
  const byTrack = new Map();
  for (const n of notes) {
    if (!byTrack.has(n.track)) byTrack.set(n.track, []);
    byTrack.get(n.track).push(n);
  }
  const lists = [...byTrack.values()].map((l) => l.sort((a, b) => a.start - b.start));
  let hs = 0, hw = 0;
  for (let i = 0; i < lists.length; i++) {
    for (let j = i + 1; j < lists.length; j++) {
      const r = harmonicScore(lists[i], lists[j]);
      hs += r.score * r.overlap; hw += r.overlap;
    }
  }
  return {
    allowedFraction: total ? good / total : 1,
    togetherSeconds: multi,
    harmony: hw ? hs / hw : 0,
    soundingSeconds: total,
  };
}

/**
 * Beat period (seconds) from note onsets via autocorrelation of an onset train.
 * Returns null when there are too few notes to tell.
 */
export function estimateBeat(notes, { minBpm = 50, maxBpm = 200 } = {}) {
  if (notes.length < 6) return null;
  const res = 0.01;
  const len = Math.ceil(Math.max(...notes.map(end)) / res) + 1;
  const train = new Float32Array(len);
  for (const n of notes) {
    const i = Math.round(n.start / res);
    for (let k = -2; k <= 2; k++) if (i + k >= 0 && i + k < len) train[i + k] += (n.vel ?? 1) * (1 - Math.abs(k) / 3);
  }
  const lagMin = Math.round(60 / maxBpm / res), lagMax = Math.round(60 / minBpm / res);
  let best = -1, bestLag = 0;
  // slow pulses (long notes) are searched up to 4x the longest beat, then folded into range
  const searchMax = Math.min(lagMax * 4, len - 1);
  const acc = new Float64Array(searchMax + 1);
  for (let lag = 1; lag <= searchMax; lag++) {
    let s = 0;
    for (let i = 0; i + lag < len; i++) s += train[i] * train[i + lag];
    acc[lag] = s / (len - lag);
  }
  for (let lag = lagMin; lag <= searchMax; lag++) {
    let beatLag = lag;
    while (beatLag > lagMax) beatLag /= 2;
    // prefer tempos near 100 bpm a little; add support from the double period
    const bpm = 60 / (beatLag * res);
    const prior = Math.exp(-0.5 * Math.log2(bpm / 100) ** 2);
    const v = (acc[lag] + 0.5 * (2 * lag <= searchMax ? acc[2 * lag] : 0)) * (0.6 + 0.4 * prior) * (lag > lagMax ? 0.9 : 1);
    if (v > best) { best = v; bestLag = beatLag; }
  }
  return best > 0 ? bestLag * res : null;
}

/** Best onset-train offsets (seconds) to shift B so its onsets meet A's. */
export function onsetOffsets(A, B, { maxOffset = 30, top = 5 } = {}) {
  if (!A.length || !B.length) return [];
  const res = 0.02;
  const mk = (L) => {
    const len = Math.ceil(Math.max(...L.map(end)) / res) + 2;
    const t = new Float32Array(len);
    for (const n of L) {
      const i = Math.round(n.start / res);
      if (i >= 0 && i < len) t[i] += 1;
      if (i + 1 < len) t[i + 1] += 0.5;
      if (i - 1 >= 0) t[i - 1] += 0.5;
    }
    return t;
  };
  const base = Math.min(0, ...A.map((n) => n.start));
  const a = mk(A.map((n) => ({ ...n, start: n.start - base }))), b = mk(B);
  const maxLag = Math.round(maxOffset / res);
  const scores = [];
  for (let lag = -Math.min(maxLag, b.length - 1); lag <= Math.min(maxLag, a.length - 1); lag++) {
    let s = 0;
    for (let i = Math.max(0, -lag); i < b.length && i + lag < a.length; i++) s += a[i + lag] * b[i];
    scores.push([lag * res + base, s]);
  }
  scores.sort((x, y) => y[1] - x[1]);
  const picked = [];
  for (const [off, s] of scores) {
    if (s <= 0 || picked.length >= top) break;
    if (picked.every((p) => Math.abs(p - off) > 0.15)) picked.push(off);
  }
  return picked;
}
