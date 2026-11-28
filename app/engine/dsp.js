// Basic DSP helpers: FFT, resampling, levels.

/** In-place iterative radix-2 complex FFT. `re`/`im` length must be a power of 2. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

export const nextPow2 = (n) => 1 << Math.ceil(Math.log2(Math.max(1, n)));

/** Resample a mono Float32Array (box pre-filter when downsampling + linear interpolation). */
export function resample(x, srIn, srOut) {
  if (srIn === srOut) return Float32Array.from(x);
  let src = x;
  const ratio = srIn / srOut;
  if (ratio > 1.5) {
    // crude anti-alias: moving average over ~ratio samples
    const k = Math.max(1, Math.round(ratio));
    src = new Float32Array(x.length);
    let acc = 0;
    for (let i = 0; i < x.length; i++) {
      acc += x[i];
      if (i >= k) acc -= x[i - k];
      src[i] = acc / Math.min(i + 1, k);
    }
  }
  const n = Math.max(1, Math.floor(x.length / ratio));
  const y = new Float32Array(n);
  const shift = ratio > 1.5 ? (Math.round(ratio) - 1) / 2 : 0; // compensate filter delay
  for (let i = 0; i < n; i++) {
    const p = i * ratio + shift;
    const i0 = Math.floor(p);
    const f = p - i0;
    const a = src[Math.min(i0, src.length - 1)];
    const b = src[Math.min(i0 + 1, src.length - 1)];
    y[i] = a + (b - a) * f;
  }
  return y;
}

export function rms(x, start = 0, end = x.length) {
  let s = 0;
  for (let i = start; i < end; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, end - start));
}

export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (g) => 20 * Math.log10(Math.max(g, 1e-12));

/** Mix a multi-channel AudioBuffer-like list of Float32Arrays to mono. */
export function toMono(channels) {
  if (channels.length === 1) return Float32Array.from(channels[0]);
  const n = channels[0].length;
  const y = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) y[i] += c[i] / channels.length;
  return y;
}

export function median(arr) {
  if (!arr.length) return NaN;
  const s = Array.from(arr).sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

export const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
export const hzToMidi = (f) => 69 + 12 * Math.log2(f / 440);

/** 4th-order Butterworth high-pass (two cascaded biquads). Removes rumble below `fc`. */
export function highpass(x, sr, fc = 55) {
  const y = Float32Array.from(x);
  for (const q of [0.5412, 1.3066]) {
    const w = (2 * Math.PI * fc) / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
    const a0 = 1 + al;
    const b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = b0, a1 = (-2 * cw) / a0, a2 = (1 - al) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < y.length; i++) {
      const v = y[i];
      const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o;
    }
  }
  return y;
}
