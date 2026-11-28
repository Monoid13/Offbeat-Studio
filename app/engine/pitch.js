// Frame-wise fundamental frequency estimation, robust to background noise.
//
// 1. Harmonic salience: for every candidate pitch, add up the (compressed) spectrum at its
//    harmonics f0, 2·f0, 3·f0 ... A voice lines up with exactly one candidate; broadband
//    noise does not, so this still works when the noise is louder than the voice.
// 2. Viterbi: choose the smoothest likely pitch path through time (voices glide, they don't
//    jump randomly from frame to frame).
// 3. YIN: refine each frame's pitch precisely around that path and measure how periodic the
//    frame is; together with loudness this decides which frames are sung.

import { fft, nextPow2, resample, hzToMidi, highpass } from './dsp.js';

export const ANALYSIS_SR = 16000;
export const HOP_S = 0.01;

const STEP = 0.2;      // candidate spacing in semitones

/**
 * Track the pitch of a mono signal.
 * Returns { hop, times, f0 (Hz, 0 = unvoiced), midi (NaN = unvoiced), aperiodicity, rmsDb }.
 */
export function trackPitch(samples, sr, opts = {}) {
  const fmin = opts.fmin ?? 65;
  const fmax = opts.fmax ?? 1100;
  const x = highpass(resample(samples, sr, ANALYSIS_SR), ANALYSIS_SR, Math.min(55, fmin * 0.85));
  const asr = ANALYSIS_SR;
  const W = 1024;
  const hop = Math.round(HOP_S * asr);
  const tauMin = Math.max(2, Math.floor(asr / (fmax * 1.06)));
  const tauMax = Math.min(W - 1, Math.ceil(asr / (fmin / 1.06)));
  const N = nextPow2(W + tauMax);
  const NS = 2048;                       // spectrum size for salience (7.8 Hz bins)
  const nFrames = Math.max(0, Math.floor((x.length - W - tauMax) / hop) + 1);

  const cum = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i];

  // candidate grid
  const cands = [];
  for (let m = hzToMidi(fmin); m <= hzToMidi(fmax); m += STEP) cands.push(440 * 2 ** ((m - 69) / 12));
  const C = cands.length;

  const rmsDb = new Float32Array(nFrames);
  const times = new Float32Array(nFrames);
  const dnAll = new Array(nFrames);
  const sal = new Float32Array(nFrames * C);
  const peaky = new Float32Array(nFrames);

  const aRe = new Float64Array(N), aIm = new Float64Array(N);
  const bRe = new Float64Array(N), bIm = new Float64Array(N);
  const sRe = new Float64Array(NS), sIm = new Float64Array(NS);
  const mag = new Float64Array(NS / 2 + 1);
  const hann = new Float64Array(NS);
  for (let i = 0; i < NS; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NS);
  const binHz = asr / NS;

  for (let f = 0; f < nFrames; f++) {
    const s = f * hop;
    times[f] = (s + W / 2) / asr;
    const e0 = cum[s + W] - cum[s];
    rmsDb[f] = 10 * Math.log10(e0 / W + 1e-12);
    const dn = new Float32Array(tauMax + 1).fill(1);
    dnAll[f] = dn;
    if (e0 < 1e-10) continue;

    // --- YIN difference function
    aRe.fill(0); aIm.fill(0); bRe.fill(0); bIm.fill(0);
    for (let j = 0; j < W; j++) aRe[j] = x[s + j];
    for (let j = 0; j < W + tauMax; j++) bRe[j] = x[s + j];
    fft(aRe, aIm); fft(bRe, bIm);
    for (let k = 0; k < N; k++) {
      const r = aRe[k] * bRe[k] + aIm[k] * bIm[k];
      const i = aRe[k] * bIm[k] - aIm[k] * bRe[k];
      aRe[k] = r; aIm[k] = i;
    }
    fft(aRe, aIm, true);
    let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      const et = cum[s + tau + W] - cum[s + tau];
      const d = Math.max(0, e0 + et - 2 * aRe[tau]);
      run += d;
      dn[tau] = run > 0 ? (d * tau) / run : 1;
    }

    // --- harmonic salience from a windowed spectrum centred on the same frame
    const c0 = s + W / 2 - NS / 2;
    for (let i = 0; i < NS; i++) {
      const j = c0 + i;
      sRe[i] = j >= 0 && j < x.length ? x[j] * hann[i] : 0;
      sIm[i] = 0;
    }
    fft(sRe, sIm);
    let total = 0;
    for (let k = 0; k <= NS / 2; k++) { mag[k] = Math.pow(sRe[k] * sRe[k] + sIm[k] * sIm[k], 0.25); total += mag[k]; }
    const meanMag = total / (NS / 2 + 1) + 1e-12;
    let best = 0, sum = 0;
    const row = f * C;
    for (let c = 0; c < C; c++) {
      const f0 = cands[c];
      const H = Math.min(12, Math.floor(5000 / f0));
      let v = 0;
      for (let h = 1; h <= H; h++) {
        const k = (h * f0) / binHz;
        const k0 = Math.floor(k);
        const peak = Math.max(mag[k0], mag[k0 + 1] ?? 0);
        // the half-way point between harmonics should be quiet for the true pitch
        const kb = ((h - 0.5) * f0) / binHz;
        const kb0 = Math.floor(kb);
        const between = Math.max(mag[kb0], mag[kb0 + 1] ?? 0);
        v += Math.pow(0.84, h - 1) * (peak - 0.5 * between);
      }
      v /= meanMag;
      sal[row + c] = v;
      sum += v;
      if (v > best) best = v;
    }
    peaky[f] = best / (Math.abs(sum / C) + 1e-9);
  }

  // --- Viterbi over candidates (normalised salience as emission, smooth-pitch transitions)
  const path = new Int32Array(nFrames);
  if (nFrames) {
    const R = Math.round(3 / STEP);          // free movement up to 3 semitones
    const perSemi = 0.12, jump = 2.0;
    let prev = new Float64Array(C), cur = new Float64Array(C);
    const back = new Int32Array(nFrames * C);
    const emission = (f, c) => {
      const row = f * C;
      let mx = 1e-9;
      for (let k = 0; k < C; k++) if (sal[row + k] > mx) mx = sal[row + k];
      return -Math.log(Math.max(0, sal[row + c]) / mx + 0.05);
    };
    for (let c = 0; c < C; c++) prev[c] = emission(0, c);
    for (let f = 1; f < nFrames; f++) {
      let bestAll = Infinity, bestAllIdx = 0;
      for (let c = 0; c < C; c++) if (prev[c] < bestAll) { bestAll = prev[c]; bestAllIdx = c; }
      const row = f * C;
      let mx = 1e-9;
      for (let k = 0; k < C; k++) if (sal[row + k] > mx) mx = sal[row + k];
      for (let c = 0; c < C; c++) {
        let b = bestAll + jump, bi = bestAllIdx;
        const lo = Math.max(0, c - R), hi = Math.min(C - 1, c + R);
        for (let p = lo; p <= hi; p++) {
          const v = prev[p] + perSemi * Math.abs(p - c) * STEP;
          if (v < b) { b = v; bi = p; }
        }
        cur[c] = b - Math.log(Math.max(0, sal[row + c]) / mx + 0.05);
        back[row + c] = bi;
      }
      [prev, cur] = [cur, prev];
    }
    let bi = 0;
    for (let c = 1; c < C; c++) if (prev[c] < prev[bi]) bi = c;
    for (let f = nFrames - 1; f >= 0; f--) {
      path[f] = bi;
      if (f > 0) bi = back[f * C + bi];
    }
  }

  // --- refine with YIN near the path, decide voicing
  const f0 = new Float32Array(nFrames);
  const midi = new Float32Array(nFrames).fill(NaN);
  const aper = new Float32Array(nFrames).fill(1);
  let peakDb = -120;
  for (let f = 0; f < nFrames; f++) peakDb = Math.max(peakDb, rmsDb[f]);
  const gate = Math.max(peakDb - 35, -65);
  const maxAper = opts.maxAperiodicity ?? 0.45;
  for (let f = 0; f < nFrames; f++) {
    const dn = dnAll[f];
    const target = cands[path[f]];
    const tc = asr / target;
    const lo = Math.max(tauMin, Math.floor(tc / 1.04)), hi = Math.min(tauMax, Math.ceil(tc * 1.04));
    let b = lo;
    for (let t = lo; t <= hi; t++) if (dn[t] < dn[b]) b = t;
    let tauF = b;
    if (b > 1 && b < tauMax) {
      const y0 = dn[b - 1], y1 = dn[b], y2 = dn[b + 1];
      const den = y0 - 2 * y1 + y2;
      if (den > 0) tauF = b + Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den));
    }
    aper[f] = dn[b];
    const periodic = dn[b] < maxAper && peaky[f] > 2.2;
    if (periodic && rmsDb[f] > gate) {
      f0[f] = asr / tauF;
      midi[f] = hzToMidi(f0[f]);
    }
  }
  // remove isolated voiced/unvoiced flickers (< 3 frames)
  const voiced = (i) => !Number.isNaN(midi[i]);
  for (let f = 1; f + 1 < nFrames; f++) {
    if (voiced(f) && !voiced(f - 1) && !voiced(f + 1)) { midi[f] = NaN; f0[f] = 0; }
  }
  // short-window (16 ms) loudness, sharp enough to see the small gap between repeated notes
  const shortDb = new Float32Array(nFrames);
  const SW = 256;
  for (let f = 0; f < nFrames; f++) {
    const c = f * hop + W / 2;
    const a = Math.max(0, c - SW / 2), b = Math.min(x.length, c + SW / 2);
    shortDb[f] = 10 * Math.log10((cum[b] - cum[a]) / Math.max(1, b - a) + 1e-12);
  }
  return { hop: HOP_S, times, f0, midi, aperiodicity: aper, rmsDb, shortDb, peakDb, duration: samples.length / sr };
}
