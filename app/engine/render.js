// Turn an arrangement back into sound: a clean synth for each part, and/or the
// recorded voices themselves re-pitched and re-timed note by note.

import { midiToHz, rms } from './dsp.js';

export const OUT_SR = 44100;
export const INSTRUMENTS = ['keys', 'pad', 'pluck', 'flute', 'bass'];

const TAIL = { keys: 0.6, pad: 0.8, pluck: 0.8, flute: 0.25, bass: 0.3 };

function addSynthNote(buf, sr, n, inst) {
  const f = midiToHz(n.midi);
  const s0 = Math.round(n.start * sr);
  const len = Math.round(n.dur * sr);
  const tail = Math.round(TAIL[inst] * sr);
  const total = len + tail;
  const amp = 0.22 * Math.pow(n.vel ?? 0.8, 1.3);
  const nyq = sr / 2;

  if (inst === 'pluck') {
    // Karplus-Strong string
    const p = Math.max(2, Math.round(sr / f));
    const ring = new Float32Array(p);
    let seed = (n.midi * 7919 + s0) >>> 0;
    for (let i = 0; i < p; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; ring[i] = (seed / 2 ** 32) * 2 - 1; }
    let idx = 0;
    for (let i = 0; i < total && s0 + i < buf.length; i++) {
      const next = ring[(idx + 1) % p];
      const damp = i < len ? 0.4985 : 0.47;
      const v = ring[idx];
      ring[idx] = damp * (v + next);
      idx = (idx + 1) % p;
      const fadeIn = Math.min(1, i / (0.002 * sr));
      if (s0 + i >= 0) buf[s0 + i] += amp * 1.4 * v * fadeIn;
    }
    return;
  }

  const spec = {
    keys: { partials: [1, 0.45, 0.25, 0.12, 0.08, 0.05], decay: (k) => 1.2 + 0.9 * k, attack: 0.004, release: 0.25 },
    pad: { partials: [1, 0.5, 0.33, 0.25, 0.2, 0.16, 0.12, 0.1], decay: () => 0.15, attack: 0.12, release: 0.5 },
    flute: { partials: [1, 0.22, 0.08], decay: () => 0, attack: 0.06, release: 0.12, vibrato: 0.004 },
    bass: { partials: [1, 0.6, 0.2, 0.08], decay: () => 0.8, attack: 0.006, release: 0.1 },
  }[inst] ?? null;
  if (!spec) return addSynthNote(buf, sr, n, 'keys');

  const relRate = 1 / spec.release;
  for (let k = 0; k < spec.partials.length; k++) {
    const h = k + 1;
    if (f * h >= nyq * 0.9) break;
    const a = spec.partials[k] * amp;
    const detune = inst === 'pad' ? [0.9977, 1.0023] : [1];
    for (const dt of detune) {
      const w = (2 * Math.PI * f * h * dt) / sr;
      let ph = (h * 1.7 + dt) % (2 * Math.PI);
      const dec = spec.decay(h);
      for (let i = 0; i < total; i++) {
        const j = s0 + i;
        if (j >= buf.length) break;
        const t = i / sr;
        let env = Math.min(1, t / spec.attack) * Math.exp(-dec * t);
        if (i >= len) env *= Math.exp(-relRate * (i - len) / sr);
        const vib = spec.vibrato && t > 0.2 ? 1 + spec.vibrato * Math.sin(2 * Math.PI * 5.2 * t) : 1;
        ph += w * vib;
        if (j >= 0) buf[j] += (a / detune.length) * env * Math.sin(ph) * (inst === 'bass' ? 1.2 : 1);
      }
    }
  }
}

/** Time-stretch `x` to `outLen` samples without changing pitch (WSOLA). */
export function wsola(x, outLen, sr) {
  const N = Math.max(64, Math.round(0.03 * sr)) & ~1;
  const Ho = N >> 1;
  const tol = Math.round(0.012 * sr);
  const y = new Float32Array(outLen + N);
  const norm = new Float32Array(outLen + N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  if (x.length < N + 2 * tol + 2) {
    // too short to stretch nicely: simple resample
    for (let i = 0; i < outLen; i++) {
      const p = (i * (x.length - 1)) / Math.max(1, outLen - 1);
      const i0 = Math.floor(p);
      y[i] = x[i0] + ((x[Math.min(i0 + 1, x.length - 1)] - x[i0]) * (p - i0));
    }
    return y.subarray(0, outLen);
  }
  const Ha = (x.length - N - 2 * tol) / Math.max(1, (outLen - N) / Ho);
  let prev = tol;
  for (let k = 0; k * Ho < outLen; k++) {
    const nominal = tol + Math.round(k * Ha);
    let pos = Math.min(nominal, x.length - N - tol - 1);
    if (k > 0) {
      // choose the input frame that best continues what we already wrote
      const nat = prev + Ho;
      let best = -Infinity;
      for (let dlt = -tol; dlt <= tol; dlt += 2) {
        const c = Math.max(0, Math.min(x.length - N, pos + dlt));
        let s = 0;
        for (let i = 0; i < N; i += 4) s += x[c + i] * (nat + i < x.length ? x[nat + i] : 0);
        if (s > best) { best = s; pos = c; }
      }
    }
    const o = k * Ho;
    for (let i = 0; i < N; i++) { y[o + i] += win[i] * x[pos + i]; norm[o + i] += win[i]; }
    prev = pos;
  }
  for (let i = 0; i < outLen; i++) if (norm[i] > 1e-3) y[i] /= norm[i];
  return y.subarray(0, outLen);
}

/** Re-pitch and re-time one recorded note: WSOLA stretch, then resample. */
function addVoiceNote(buf, sr, n, src) {
  const { samples, sr: ssr } = src;
  const r = Math.pow(2, (n.midi - n.srcPitch) / 12);
  const d = n.dilate ?? 1;
  const len = Math.round(n.dur * sr);
  if (len < 4) return;
  const lo = Math.max(0, Math.round(n.srcStart * ssr));
  const avail = Math.round(n.srcDur * ssr);
  const want = Math.round((n.dur / d) * ssr);
  const seg = samples.subarray(lo, Math.min(samples.length, lo + Math.max(16, Math.min(avail, want))));
  if (seg.length < 16) return;
  const step = (r * ssr) / sr;                 // stretched-signal samples per output sample
  const Lt = Math.ceil(len * step) + 2;
  const st = wsola(seg, Lt, ssr);
  const out0 = Math.round(n.start * sr);
  const fade = Math.min(Math.round(0.01 * sr), len >> 1);
  for (let i = 0; i < len; i++) {
    const j = out0 + i;
    if (j < 0 || j >= buf.length) continue;
    const p = i * step;
    const i0 = Math.floor(p);
    if (i0 + 1 >= st.length) break;
    const v = st[i0] + (st[i0 + 1] - st[i0]) * (p - i0);
    const env = Math.min(1, i / fade, (len - i) / fade);
    buf[j] += v * env * (n.voiceGain ?? 1);
  }
}

function reverb(x, sr, amount) {
  if (amount <= 0) return [x, x];
  const sc = sr / 44100;
  const combs = [1116, 1188, 1277, 1356, 1422, 1491].map((l) => Math.round(l * sc));
  const aps = [556, 441, 341].map((l) => Math.round(l * sc));
  const run = (offset) => {
    const y = new Float32Array(x.length);
    for (const L0 of combs) {
      const L = L0 + offset;
      const b = new Float32Array(L);
      let i = 0, lp = 0;
      for (let n = 0; n < x.length; n++) {
        const o = b[i];
        lp = o * 0.8 + lp * 0.2;
        b[i] = x[n] * 0.015 + lp * 0.84;
        y[n] += o;
        i = (i + 1) % L;
      }
    }
    for (const L0 of aps) {
      const L = L0 + offset;
      const b = new Float32Array(L);
      let i = 0;
      for (let n = 0; n < y.length; n++) {
        const o = b[i];
        b[i] = y[n] + o * 0.5;
        y[n] = o - y[n];
        i = (i + 1) % L;
      }
    }
    return y;
  };
  const wl = run(0), wr = run(23);
  const l = new Float32Array(x.length), r = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    l[n] = x[n] + amount * wl[n];
    r[n] = x[n] + amount * wr[n];
  }
  return [l, r];
}

/**
 * Render an arrangement to stereo.
 * options: { mode: 'synth'|'voice'|'both', instruments: {trackId: name}, reverb: 0..1,
 *            sources: {trackId: {samples, sr}}, sr }
 */
export function renderArrangement(arr, options = {}) {
  const sr = options.sr ?? OUT_SR;
  const mode = options.mode ?? 'synth';
  const reverbAmt = options.reverb ?? 0.35;
  const notes = arr.notes ?? [];
  const endT = notes.length ? Math.max(...notes.map((n) => n.start + n.dur)) + 1.5 : 1;
  const N = Math.ceil(endT * sr);
  const L = new Float32Array(N), R = new Float32Array(N);
  const trackIds = [...new Set((arr.tracks ?? []).map((t) => t.id))];
  const instFor = (id, i) => options.instruments?.[id] ?? INSTRUMENTS[i % 4];

  trackIds.forEach((id, i) => {
    const mine = notes.filter((n) => n.track === id);
    if (!mine.length) return;
    const pan = trackIds.length === 1 ? 0 : -0.6 + (1.2 * i) / (trackIds.length - 1);
    const gl = Math.cos(((pan + 1) * Math.PI) / 4), gr = Math.sin(((pan + 1) * Math.PI) / 4);
    const buf = new Float32Array(N);
    const src = options.sources?.[id];
    const useVoice = (mode === 'voice' || mode === 'both') && src;
    // Harsh notes (shouts, screams, cracked or very rough notes) are not played from the
    // recording: the clean instrument plays that note instead, so the result stays pleasant.
    const synthNotes = mode === 'synth' || !useVoice ? mine
      : mode === 'both' ? mine : mine.filter((n) => n.harsh);
    if (synthNotes.length) {
      const sb = new Float32Array(N);
      for (const n of synthNotes) addSynthNote(sb, sr, n, instFor(id, i));
      const g = mode === 'both' && useVoice ? 0.4 : 1;
      for (let k = 0; k < N; k++) buf[k] += g * sb[k];
    }
    if (useVoice) {
      // level-match recordings, and compress note-to-note loudness so shouts don't jump out
      const level = rms(src.samples) || 1e-3;
      const dbs = mine.map((n) => n.db).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      const medDb = dbs.length ? dbs[dbs.length >> 1] : 0;
      const vb = new Float32Array(N);
      for (const n of mine) {
        if (n.harsh) continue;
        const comp = Number.isFinite(n.db) ? Math.pow(10, (-0.6 * (n.db - medDb)) / 20) : 1;
        addVoiceNote(vb, sr, { ...n, voiceGain: (0.08 / level) * Math.sqrt(n.vel ?? 1) * Math.min(2, comp) }, src);
      }
      for (let k = 0; k < N; k++) buf[k] += vb[k];
    }
    for (let k = 0; k < N; k++) { L[k] += gl * buf[k]; R[k] += gr * buf[k]; }
  });

  const mono = new Float32Array(N);
  for (let k = 0; k < N; k++) mono[k] = 0.5 * (L[k] + R[k]);
  const [wl, wr] = reverb(mono, sr, reverbAmt);
  for (let k = 0; k < N; k++) { L[k] += wl[k] - mono[k]; R[k] += wr[k] - mono[k]; }

  // master: high-pass DC, then normalise to -1 dBFS peak
  let peak = 0;
  for (const ch of [L, R]) {
    let prevX = 0, prevY = 0;
    for (let k = 0; k < N; k++) {
      const y = ch[k] - prevX + 0.995 * prevY;
      prevX = ch[k]; prevY = y; ch[k] = y;
      peak = Math.max(peak, Math.abs(y));
    }
  }
  const target = Math.pow(10, -1 / 20);
  if (peak > 0) {
    const g = target / peak;
    for (let k = 0; k < N; k++) { L[k] *= g; R[k] *= g; }
  }
  return { left: L, right: R, sr, duration: N / sr };
}
