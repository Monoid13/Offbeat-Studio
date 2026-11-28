// Frame-wise fundamental frequency estimation (YIN, FFT-accelerated).

import { fft, nextPow2, resample, hzToMidi } from './dsp.js';

export const ANALYSIS_SR = 16000;
export const HOP_S = 0.01;

/**
 * Track the pitch of a mono signal.
 * Returns { hop, times, f0 (Hz, 0 = unvoiced), midi (NaN = unvoiced), aperiodicity, rmsDb }.
 */
export function trackPitch(samples, sr, opts = {}) {
  const fmin = opts.fmin ?? 65;
  const fmax = opts.fmax ?? 1100;
  const threshold = opts.threshold ?? 0.12;
  const x = resample(samples, sr, ANALYSIS_SR);
  const asr = ANALYSIS_SR;
  const W = 1024;
  const hop = Math.round(HOP_S * asr);
  const tauMin = Math.max(2, Math.floor(asr / fmax));
  const tauMax = Math.min(W - 1, Math.ceil(asr / fmin));
  const N = nextPow2(W + tauMax);
  const nFrames = Math.max(0, Math.floor((x.length - W - tauMax) / hop) + 1);

  // prefix sum of squares for window energies
  const cum = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i];

  const f0 = new Float32Array(nFrames);
  const midi = new Float32Array(nFrames).fill(NaN);
  const aper = new Float32Array(nFrames).fill(1);
  const rmsDb = new Float32Array(nFrames);
  const times = new Float32Array(nFrames);

  const aRe = new Float64Array(N), aIm = new Float64Array(N);
  const bRe = new Float64Array(N), bIm = new Float64Array(N);
  const d = new Float64Array(tauMax + 1);
  const dn = new Float64Array(tauMax + 1);

  for (let f = 0; f < nFrames; f++) {
    const s = f * hop;
    times[f] = (s + W / 2) / asr;
    const e0 = cum[s + W] - cum[s];
    rmsDb[f] = 10 * Math.log10(e0 / W + 1e-12);
    if (e0 < 1e-9) continue;

    aRe.fill(0); aIm.fill(0); bRe.fill(0); bIm.fill(0);
    for (let j = 0; j < W; j++) aRe[j] = x[s + j];
    for (let j = 0; j < W + tauMax; j++) bRe[j] = x[s + j];
    fft(aRe, aIm); fft(bRe, bIm);
    // r(tau) = sum a_j b_{j+tau}  ->  IFFT(conj(A) * B)
    for (let k = 0; k < N; k++) {
      const r = aRe[k] * bRe[k] + aIm[k] * bIm[k];
      const i = aRe[k] * bIm[k] - aIm[k] * bRe[k];
      aRe[k] = r; aIm[k] = i;
    }
    fft(aRe, aIm, true);

    d[0] = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      const et = cum[s + tau + W] - cum[s + tau];
      d[tau] = Math.max(0, e0 + et - 2 * aRe[tau]);
    }
    // cumulative mean normalised difference
    dn[0] = 1;
    let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      run += d[tau];
      dn[tau] = run > 0 ? (d[tau] * tau) / run : 1;
    }
    let best = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (dn[tau] < threshold) {
        while (tau + 1 <= tauMax && dn[tau + 1] < dn[tau]) tau++;
        best = tau;
        break;
      }
    }
    if (best < 0) {
      // no dip under the threshold: global minimum, flagged by its aperiodicity
      let m = Infinity;
      for (let tau = tauMin; tau <= tauMax; tau++) if (dn[tau] < m) { m = dn[tau]; best = tau; }
    }
    let tauF = best;
    if (best > tauMin && best < tauMax) {
      const y0 = dn[best - 1], y1 = dn[best], y2 = dn[best + 1];
      const den = y0 - 2 * y1 + y2;
      if (den > 0) tauF = best + Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den));
    }
    aper[f] = dn[best];
    f0[f] = asr / tauF;
  }

  // voicing decision: periodic enough and not too quiet relative to the loudest part
  let peakDb = -120;
  for (let f = 0; f < nFrames; f++) peakDb = Math.max(peakDb, rmsDb[f]);
  const gate = Math.max(peakDb - 35, -60);
  const maxAper = opts.maxAperiodicity ?? 0.25;
  for (let f = 0; f < nFrames; f++) {
    if (f0[f] > 0 && aper[f] < maxAper && rmsDb[f] > gate) midi[f] = hzToMidi(f0[f]);
    else f0[f] = 0;
  }
  return { hop: HOP_S, times, f0, midi, aperiodicity: aper, rmsDb, peakDb, duration: samples.length / sr };
}
