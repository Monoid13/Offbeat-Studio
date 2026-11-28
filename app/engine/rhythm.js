// Rhythm analysis: everything needed to build (and explain) the beat grid of a take.
//
//   onsets      when notes start
//   beat        the pulse length, found by autocorrelating the onsets (which time gaps keep
//               repeating?), with the other tempos that were considered
//   phase       where the beat lines fall: the circular average of the onsets around the beat
//   subdivision straight (2 per beat) or triplet (3 per beat) feel, whichever grid the notes
//               actually sit closer to
//   meter       3 or 4 beats per bar, from which beat positions get the strongest notes
//   barStart    the time of the first downbeat

const res = 0.01;

/** Ranked tempo candidates from note onsets. */
export function beatCandidates(notes, { minBpm = 50, maxBpm = 200 } = {}) {
  if (notes.length < 6) return [];
  const end = Math.max(...notes.map((n) => n.start + n.dur));
  const len = Math.ceil(end / res) + 1;
  const train = new Float32Array(len);
  for (const n of notes) {
    const i = Math.round(n.start / res);
    for (let k = -2; k <= 2; k++) if (i + k >= 0 && i + k < len) train[i + k] += (n.vel ?? 1) * (1 - Math.abs(k) / 3);
  }
  const lagMin = Math.round(60 / maxBpm / res), lagMax = Math.round(60 / minBpm / res);
  const searchMax = Math.min(lagMax * 3, len - 1);
  const acc = new Float64Array(lagMax * 3 + 1);
  for (let lag = 1; lag <= searchMax; lag++) {
    let s = 0;
    for (let i = 0; i + lag < len; i++) s += train[i] * train[i + lag];
    acc[lag] = s / len;   // divide by the whole length: long gaps a short take barely shows count less
  }
  // A true beat repeats at its own length and is backed up by repeats at 2x (duple bars)
  // or 3x (triple bars). Slow pulses with a note only every 2 or 3 beats are still found
  // through those multiples.
  const scored = [];
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const bpm = 60 / (lag * res);
    const prior = Math.exp(-0.5 * Math.log2(bpm / 100) ** 2);   // gentle preference for ~100 bpm
    const v = (acc[lag] + 0.5 * acc[2 * lag] + 0.4 * acc[3 * lag]) * (0.6 + 0.4 * prior);
    if (v > 0) scored.push({ beat: lag * res, bpm, strength: v });
  }
  scored.sort((a, b) => b.strength - a.strength);
  const out = [];
  for (const c of scored) {
    if (out.every((o) => Math.abs(o.bpm - c.bpm) / o.bpm > 0.06)) out.push(c);
    if (out.length >= 4) break;
  }
  const top = out[0]?.strength || 1;
  return out.map((c) => ({ ...c, strength: c.strength / top }));
}

/** Where the beat lines fall: circular mean of onsets modulo the beat. */
export function beatPhase(notes, beat) {
  let sx = 0, sy = 0, w = 0;
  for (const n of notes) {
    const a = (2 * Math.PI * n.start) / beat;
    const wt = n.vel ?? 1;
    sx += Math.cos(a) * wt; sy += Math.sin(a) * wt; w += wt;
  }
  const r = w ? Math.hypot(sx, sy) / w : 0;                     // 1 = every onset on the beat
  let phase = (Math.atan2(sy, sx) / (2 * Math.PI)) * beat;
  phase = ((phase % beat) + beat) % beat;
  const spread = r > 0 ? Math.sqrt(-2 * Math.log(Math.max(r, 1e-6))) / (2 * Math.PI) * beat : beat; // circular std
  return { phase, steadiness: r, spread };
}

const gridDist = (t, phase, g) => {
  const x = (t - phase) / g;
  return Math.abs(x - Math.round(x)) * g;
};

/** Straight (2) or triplet (3) feel: which grid do the onsets actually sit on? */
export function chooseSubdivision(notes, beat, phase) {
  const err = {};
  for (const sub of [2, 3]) {
    const g = beat / sub;
    const d = notes.map((n) => gridDist(n.start, phase, g));
    // compare to what random placement would give (g/4) so the finer grid isn't favoured
    err[sub] = { ms: (1000 * d.reduce((a, b) => a + b, 0)) / Math.max(1, d.length), ratio: d.reduce((a, b) => a + b, 0) / Math.max(1, d.length) / (g / 4) };
  }
  const sub = err[3].ratio < 0.8 * err[2].ratio ? 3 : 2;
  return { sub, err };
}

/** 3 or 4 beats per bar, and where bar 1 begins. */
export function chooseMeter(notes, beat, phase) {
  const acc = new Map();
  for (const n of notes) {
    const k = Math.round((n.start - phase) / beat);
    if (gridDist(n.start, phase, beat) > 0.25 * beat) continue;    // only notes on a beat
    acc.set(k, (acc.get(k) ?? 0) + (n.vel ?? 1) * Math.min(n.dur, beat * 2));
  }
  const keys = [...acc.keys()];
  if (keys.length < 6) return { meter: 4, downbeat: 0, scores: { 3: 1, 4: 1 } };
  const k0 = Math.min(...keys), k1 = Math.max(...keys);
  const seq = [];
  for (let k = k0; k <= k1; k++) seq.push(acc.get(k) ?? 0);
  const mean = seq.reduce((a, b) => a + b, 0) / seq.length || 1;
  const scores = {};
  const best = {};
  for (const m of [3, 4]) {
    const vals = [];
    for (let o = 0; o < m; o++) {
      let s = 0, c = 0;
      for (let i = o; i < seq.length; i += m) { s += seq[i]; c++; }
      vals.push(c ? s / c / mean : 0);
    }
    const top = Math.max(...vals);
    scores[m] = top;
    // In 4/4, beats 1 and 3 are both strong and hard to tell apart; most songs start on
    // beat 1, so when the first note's position is nearly as strong, the bar starts there.
    let b = vals.indexOf(top);
    if (vals[0] >= 0.85 * top) b = 0;
    else if (m === 4 && b === 2 && vals[0] >= 0.6 * top) b = 0;   // beat 1 vs beat 3: start with the music
    best[m] = b;
  }
  const meter = scores[3] > scores[4] * 1.1 ? 3 : 4;
  return { meter, downbeat: k0 + best[meter], scores };
}

/** Full rhythm analysis of a note list. */
export function analyzeRhythm(notes, { fallback = true } = {}) {
  const sorted = [...notes].sort((a, b) => a.start - b.start);
  const out = { onsets: sorted.length, firstOnset: sorted[0]?.start ?? 0, method: 'none', candidates: [] };
  if (sorted.length < 2) return out;
  const cands = beatCandidates(sorted);
  out.candidates = cands.slice(0, 3).map((c) => ({ bpm: Math.round(c.bpm), strength: +c.strength.toFixed(2) }));
  let beat = cands[0]?.beat ?? null;
  if (beat) out.method = 'autocorrelation';
  if (!beat && fallback && sorted.length >= 4) {
    const ioi = [];
    for (let i = 1; i < sorted.length; i++) ioi.push(sorted[i].start - sorted[i - 1].start);
    ioi.sort((a, b) => a - b);
    beat = ioi[ioi.length >> 1];
    while (beat < 0.3) beat *= 2;
    while (beat > 0.9) beat /= 2;
    out.method = 'typical gap';
  }
  if (!beat) return out;
  const { phase, steadiness, spread } = beatPhase(sorted, beat);
  const { sub, err } = chooseSubdivision(sorted, beat, phase);
  const { meter, downbeat, scores } = chooseMeter(sorted, beat, phase);
  const grid = beat / sub;
  const onGrid = sorted.filter((n) => gridDist(n.start, phase, grid) <= 0.06).length / sorted.length;
  // bar 1 = the first downbeat at or after the first note; notes before it are a pickup
  const barLen = meter * beat;
  const first = sorted[0].start - 0.25 * beat;
  let barStart = phase + downbeat * beat;
  while (barStart - barLen >= first) barStart -= barLen;
  while (barStart < first) barStart += barLen;
  const pickup = sorted.filter((n) => n.start < barStart - 0.25 * beat).length;
  Object.assign(out, {
    beat, bpm: 60 / beat, phase, steadiness, spreadMs: spread * 1000,
    sub, subErr: err, meter, meterScores: scores,
    barStart, pickup, onGrid,
  });
  return out;
}

/** How many of B's onsets land within `tol` of one of A's onsets (count, of how many). */
export function onsetMatches(A, B, tol = 0.05) {
  const on = A.map((n) => n.start).sort((a, b) => a - b);
  if (!on.length) return { hit: 0, of: 0 };
  let hit = 0, of = 0;
  const lo = on[0] - tol, hi = Math.max(...A.map((n) => n.start + n.dur));
  for (const b of B) {
    if (b.start < lo || b.start > hi) continue;
    of++;
    let l = 0, r = on.length - 1;
    while (l < r) { const m = (l + r) >> 1; if (on[m] < b.start) l = m + 1; else r = m; }
    const d = Math.min(Math.abs(on[l] - b.start), l > 0 ? Math.abs(on[l - 1] - b.start) : Infinity);
    if (d <= tol) hit++;
  }
  return { hit, of };
}
