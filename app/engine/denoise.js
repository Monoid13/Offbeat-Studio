// Background-noise detection and removal.
//
// Stage 1 (needs no pitch): learn the noise spectrum, then suppress it with a Wiener-style
//   gain. The noise is estimated three ways and combined:
//     - local: the quietest level of each frequency over a ~3 s window (tracks changing noise)
//     - global: a low percentile over the whole take (catches steady noise and mains hum)
//     - smoothed across frequency: noise is broad, a voice is a set of narrow peaks, so a
//       narrow peak in the local estimate is voice leaking in, and is capped
//   A voice puts its energy into a handful of harmonics, so even when the noise is louder
//   overall, the voice still stands out in those frequencies and survives.
//
// Stage 2 (once the pitch is known): keep only the energy at the voice's harmonics
//   (f0, 2·f0, 3·f0, ...) during sung notes. This removes noise that sits between the
//   harmonics, including noise louder than the voice, and also smooths rough, raspy tone.

import { fft } from './dsp.js';

const BLOCK = 16; // frames per block in the noise estimate

function params(sr) {
  const N = sr > 32000 ? 2048 : sr > 16000 ? 1024 : 512;
  return { N, H: N / 4, K: N / 2 + 1 };
}

function sqrtHann(N) {
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  return w;
}

function frameCount(len, N, H) {
  return Math.max(1, Math.ceil((len + N) / H));
}

/** Learn the noise spectrum of a recording. */
export function noiseProfile(x, sr) {
  const { N, H, K } = params(sr);
  const F = frameCount(x.length, N, H);
  const B = Math.ceil(F / BLOCK);
  const win = sqrtHann(N);
  const re = new Float64Array(N), im = new Float64Array(N);
  const S = new Float64Array(K);
  const blockMin = new Float32Array(B * K).fill(Infinity);
  const alpha = 0.8;
  let seen = false;
  for (let f = 0; f < F; f++) {
    const s0 = f * H - N;
    for (let i = 0; i < N; i++) {
      const j = s0 + i;
      re[i] = j >= 0 && j < x.length ? x[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    const b = Math.floor(f / BLOCK);
    // frames that overlap the zero padding at either end would look like silence: skip them
    const inside = s0 >= 0 && s0 + N <= x.length;
    if (!inside && x.length >= N) continue;
    for (let k = 0; k < K; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      S[k] = !seen ? p : alpha * S[k] + (1 - alpha) * p;
      const idx = b * K + k;
      if (S[k] < blockMin[idx]) blockMin[idx] = S[k];
    }
    seen = true;
  }
  // blocks with no usable frame borrow from the nearest block that has one
  const valid = [];
  for (let b = 0; b < B; b++) if (Number.isFinite(blockMin[b * K])) valid.push(b);
  if (!valid.length) blockMin.fill(1e-12);
  else {
    for (let b = 0; b < B; b++) {
      if (Number.isFinite(blockMin[b * K])) continue;
      const src = valid.reduce((a, v) => (Math.abs(v - b) < Math.abs(a - b) ? v : a), valid[0]);
      blockMin.copyWithin(b * K, src * K, src * K + K);
    }
  }

  const bias = 1.8;
  const blockS = (BLOCK * H) / sr;
  const R = Math.max(1, Math.round(1.5 / blockS));
  // local: sliding minimum over +-1.5 s of blocks
  const local = new Float32Array(B * K);
  for (let b = 0; b < B; b++) {
    const lo = Math.max(0, b - R), hi = Math.min(B - 1, b + R);
    for (let k = 0; k < K; k++) {
      let m = Infinity;
      for (let c = lo; c <= hi; c++) m = Math.min(m, blockMin[c * K + k]);
      local[b * K + k] = m * bias;
    }
  }
  // global: 20th percentile of each frequency over the whole take
  const global = new Float32Array(K);
  const col = new Float32Array(B);
  for (let k = 0; k < K; k++) {
    for (let b = 0; b < B; b++) col[b] = blockMin[b * K + k];
    col.sort();
    global[k] = col[Math.floor(0.2 * (B - 1))] * bias;
  }
  // combine: cap narrow peaks of the local estimate (voice leakage), keep steady lines (hum)
  const noise = new Float32Array(B * K);
  const tmp = new Float32Array(9);
  for (let b = 0; b < B; b++) {
    for (let k = 0; k < K; k++) {
      let n = 0;
      for (let d = -4; d <= 4; d++) {
        const kk = Math.min(K - 1, Math.max(0, k + d));
        tmp[n++] = local[b * K + kk];
      }
      tmp.sort();
      const smooth = tmp[4];
      noise[b * K + k] = Math.min(local[b * K + k], Math.max(smooth, 1.5 * global[k]));
    }
  }

  // describe the noise: hum lines at 50/60 Hz, and how much it changes over time
  const binHz = sr / N;
  let hum = null;
  for (const base of [50, 60]) {
    let ratio = 0, cnt = 0;
    for (let h = 1; h <= 4; h++) {
      const k = Math.round((h * base) / binHz);
      if (k + 3 >= K) break;
      const around = (global[k - 3] + global[k + 3] + global[Math.max(0, k - 2)] + global[k + 2]) / 4;
      ratio += 10 * Math.log10((Math.max(global[k - 1], global[k], global[k + 1]) + 1e-20) / (around + 1e-20));
      cnt++;
    }
    if (cnt && ratio / cnt > 8 && (!hum || ratio / cnt > hum.db)) hum = { hz: base, db: ratio / cnt };
  }
  const blockDb = [];
  for (let b = 0; b < B; b++) {
    let e = 0;
    for (let k = 0; k < K; k++) e += noise[b * K + k];
    blockDb.push(10 * Math.log10(e + 1e-20));
  }
  const mean = blockDb.reduce((a, v) => a + v, 0) / B;
  const sd = Math.sqrt(blockDb.reduce((a, v) => a + (v - mean) ** 2, 0) / B);

  return { sr, N, H, K, F, B, noise, global, hum: hum?.hz ?? null, changing: sd > 3 };
}

function noiseAt(profile, f, k) {
  const { B, K, noise } = profile;
  const pos = f / BLOCK - 0.5;
  const b0 = Math.max(0, Math.min(B - 1, Math.floor(pos)));
  const b1 = Math.min(B - 1, b0 + 1);
  const t = Math.max(0, Math.min(1, pos - b0));
  return noise[b0 * K + k] * (1 - t) + noise[b1 * K + k] * t;
}

/**
 * Remove the noise.
 * opts.f0At(t) -> Hz or 0: enables the harmonic stage.  opts.strength 0..1 (default 1).
 * Returns { samples, snrDb } (snrDb = voice-to-noise ratio measured while the voice is active).
 */
export function suppress(x, sr, profile, opts = {}) {
  const { N, H, K, F } = profile;
  const win = sqrtHann(N);
  const re = new Float64Array(N), im = new Float64Array(N);
  const prevS = new Float64Array(K);
  const out = new Float64Array(x.length + 2 * N);
  const gMin = Math.pow(10, -(opts.floorDb ?? 26) / 20);
  const binHz = sr / N;
  const f0At = opts.f0At;
  const G = new Float64Array(K);
  const M = new Float64Array(K);
  let voiceE = 0, noiseE = 0;

  for (let f = 0; f < F; f++) {
    const s0 = f * H - N;
    for (let i = 0; i < N; i++) {
      const j = s0 + i;
      re[i] = j >= 0 && j < x.length ? x[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    let frameSig = 0, frameNoise = 0;
    for (let k = 0; k < K; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const n = noiseAt(profile, f, k) + 1e-20;
      const gamma = p / n;
      const xi = 0.96 * (prevS[k] / n) + 0.04 * Math.max(gamma - 1, 0);
      G[k] = Math.max(gMin, xi / (1 + xi));
      frameSig += Math.max(p - n, 0);
      frameNoise += n;
    }
    // 3-tap smoothing across frequency reduces "musical noise" chirps
    let prev = G[0];
    for (let k = 1; k < K - 1; k++) {
      const cur = G[k];
      G[k] = Math.max(gMin, 0.25 * prev + 0.5 * cur + 0.25 * G[k + 1]);
      prev = cur;
    }
    // harmonic stage
    const t = (f * H - N / 2) / sr;
    const f0 = f0At ? f0At(t) : 0;
    if (f0At) {
      if (f0 > 0) {
        const sigma = Math.max(1.5 * binHz, 0.035 * f0);
        const floor = 0.12;
        M.fill(0);
        for (let h = 1; h * f0 < Math.min(sr / 2, 9000); h++) {
          const fc = h * f0;
          const k0 = Math.max(0, Math.floor((fc - 3 * sigma) / binHz));
          const k1 = Math.min(K - 1, Math.ceil((fc + 3 * sigma) / binHz));
          for (let k = k0; k <= k1; k++) {
            const d = (k * binHz - fc) / sigma;
            M[k] = Math.max(M[k], Math.exp(-0.5 * d * d));
          }
        }
        for (let k = 0; k < K; k++) G[k] *= floor + (1 - floor) * M[k];
      } else {
        for (let k = 0; k < K; k++) G[k] *= 0.35; // between notes: keep only a little
      }
    }
    for (let k = 0; k < K; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      prevS[k] = G[k] * G[k] * p;
    }
    if (frameSig > 2 * frameNoise) { voiceE += frameSig; noiseE += frameNoise; }
    // apply gain (mirror for the negative frequencies), inverse FFT, overlap-add
    for (let k = 0; k < K; k++) {
      re[k] *= G[k]; im[k] *= G[k];
      if (k > 0 && k < N / 2) { re[N - k] *= G[k]; im[N - k] *= G[k]; }
    }
    fft(re, im, true);
    for (let i = 0; i < N; i++) out[f * H + i] += re[i] * win[i] * 0.5;
  }
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = out[i + N];
  return { samples: y, snrDb: voiceE > 0 ? 10 * Math.log10(voiceE / noiseE) : null };
}

/** Convenience: a pitch lookup over a contour from the pitch tracker. */
export function f0Lookup(contour) {
  const { times, f0 } = contour;
  const hop = times.length > 1 ? times[1] - times[0] : 0.01;
  const t0 = times[0] ?? 0;
  return (t) => {
    const i = Math.round((t - t0) / hop);
    if (i < 0 || i >= f0.length) return 0;
    // a note's harmonics need a steady pitch: use the frame itself, falling back to neighbours
    return f0[i] || f0[Math.max(0, i - 1)] || f0[Math.min(f0.length - 1, i + 1)] || 0;
  };
}
