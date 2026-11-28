// Turn an arrangement back into sound: a clean synth for each part, and/or the
// recorded voices themselves re-pitched and re-timed note by note.

import { midiToHz, rms } from './dsp.js';

export const OUT_SR = 44100;
export const INSTRUMENTS = ['keys', 'pad', 'pluck', 'flute', 'bass'];

const TAIL = { keys: 0.9, pad: 1.0, pluck: 1.0, flute: 0.3, bass: 0.35 };
// gentle low-pass per instrument: removes the harsh top end of the raw oscillators
export const TONE_HZ = { keys: 5200, pad: 3400, pluck: 4200, flute: 5600, bass: 1400, voice: 7000 };

const SPECS = {
  // electric-piano-like: soft fundamental-heavy tone plus a quickly fading bell "tine"
  keys: { partials: [1, 0.36, 0.14, 0.07, 0.035], decay: (k) => 0.9 + 0.8 * k, attack: 0.006, release: 0.3,
    extra: [{ ratio: 4.02, amp: 0.05, decay: 14 }] },
  // warm pad: three slightly detuned voices, slow swell
  pad: { partials: [1, 0.42, 0.2, 0.11, 0.06, 0.035], decay: () => 0.05, attack: 0.18, release: 0.6,
    detune: [0.9965, 1, 1.0035] },
  // flute: almost pure, with a gentle delayed vibrato
  flute: { partials: [1, 0.12, 0.04], decay: () => 0, attack: 0.07, release: 0.14, vibrato: 0.003 },
  // round bass
  bass: { partials: [1, 0.32, 0.09], decay: () => 0.6, attack: 0.01, release: 0.12 },
};

function addSynthNote(buf, sr, n, inst, renderDur) {
  const f = midiToHz(n.midi);
  const s0 = Math.round(n.start * sr);
  const len = Math.round((renderDur ?? n.dur) * sr);
  const tail = Math.round(TAIL[inst] * sr);
  const total = len + tail;
  const vel = n.vel ?? 0.8;
  const amp = 0.2 * Math.pow(vel, 1.2);
  const nyq = sr / 2;
  // brightness follows playing strength and falls for high notes, like real instruments
  const bright = Math.max(0.35, Math.min(1, 0.55 + 0.45 * vel - Math.max(0, n.midi - 64) / 48));

  if (inst === 'pluck') {
    // Karplus-Strong string, softened by a one-pole low-pass on the excitation
    const p = Math.max(2, Math.round(sr / f));
    const ring = new Float32Array(p);
    let seed = (n.midi * 7919 + s0) >>> 0, lp = 0;
    for (let i = 0; i < p; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      lp = lp + (0.35 + 0.4 * bright) * ((seed / 2 ** 32) * 2 - 1 - lp);
      ring[i] = lp;
    }
    let idx = 0;
    for (let i = 0; i < total && s0 + i < buf.length; i++) {
      const next = ring[(idx + 1) % p];
      const damp = i < len ? 0.4982 : 0.46;
      const v = ring[idx];
      ring[idx] = damp * (v + next);
      idx = (idx + 1) % p;
      const fadeIn = Math.min(1, i / (0.003 * sr));
      if (s0 + i >= 0) buf[s0 + i] += amp * 1.8 * v * fadeIn;
    }
    return;
  }

  const spec = SPECS[inst] ?? SPECS.keys;
  const relRate = 1 / spec.release;
  const detune = spec.detune ?? [1];
  const parts = spec.partials.map((a, k) => ({ ratio: k + 1, amp: a * Math.pow(bright, k), decay: spec.decay(k + 1) }))
    .concat((spec.extra ?? []).map((e) => ({ ...e, amp: e.amp * bright })));
  for (const pt of parts) {
    if (f * pt.ratio >= nyq * 0.85) continue;
    for (const dt of detune) {
      const w = (2 * Math.PI * f * pt.ratio * dt) / sr;
      let ph = (pt.ratio * 1.7 + dt * 3.1) % (2 * Math.PI);
      const a = (pt.amp * amp) / detune.length;
      for (let i = 0; i < total; i++) {
        const j = s0 + i;
        if (j >= buf.length) break;
        const t = i / sr;
        const att = Math.min(1, t / spec.attack);
        let env = att * att * (3 - 2 * att) * Math.exp(-pt.decay * t);   // smooth (s-curve) attack
        if (i >= len) env *= Math.exp((-relRate * (i - len)) / sr);
        const vib = spec.vibrato && t > 0.25 ? 1 + spec.vibrato * Math.sin(2 * Math.PI * 5 * t) * Math.min(1, (t - 0.25) / 0.3) : 1;
        ph += w * vib;
        if (j >= 0) buf[j] += a * env * Math.sin(ph);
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

/** One-pole low-pass, in place. */
function lowpass(x, sr, hz) {
  const a = 1 - Math.exp((-2 * Math.PI * hz) / sr);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y += a * (x[i] - y); x[i] = y; }
  return x;
}

/**
 * Feedback-delay-network reverb: 8 delay lines mixed through a Householder matrix with
 * high-frequency damping. Smoother and less metallic than comb filters. Returns wet L/R.
 */
export function reverb(x, sr, amount, rt60 = 1.7) {
  const N = x.length;
  const wl = new Float32Array(N), wr = new Float32Array(N);
  if (amount <= 0) return [wl, wr];
  const sc = sr / 44100;
  const lens = [1031, 1327, 1523, 1801, 2053, 2311, 2633, 2971].map((l) => Math.round(l * sc));
  const gains = lens.map((l) => Math.pow(10, (-3 * l) / (sr * rt60)));
  const lines = lens.map((l) => new Float32Array(l));
  const idx = new Int32Array(8);
  const damp = new Float32Array(8);
  const dc = 0.35;                                   // high-frequency damping per pass
  const pre = Math.round(0.025 * sr);                // 25 ms pre-delay keeps the dry note clear
  // reverb input: high-passed (no low mud) and diffused by two all-passes
  const inp = new Float32Array(N);
  let hp = 0, prevX = 0;
  for (let i = 0; i < N; i++) { hp = 0.97 * (hp + x[i] - prevX); prevX = x[i]; inp[i] = hp; }
  for (const [L0, g] of [[142, 0.6], [379, 0.6]]) {
    const L = Math.round(L0 * sc), b = new Float32Array(L);
    let k = 0;
    for (let i = 0; i < N; i++) {
      const o = b[k];
      const v = inp[i] + g * o;
      b[k] = v;
      inp[i] = o - g * v;
      k = (k + 1) % L;
    }
  }
  const out = new Float32Array(8);
  for (let i = 0; i < N; i++) {
    const xin = i >= pre ? inp[i - pre] * 0.35 : 0;
    let sum = 0;
    for (let l = 0; l < 8; l++) {
      const v = lines[l][idx[l]];
      damp[l] += (1 - dc) * (v - damp[l]);
      out[l] = damp[l] * gains[l];
      sum += out[l];
    }
    const h = (2 / 8) * sum;                          // Householder: x - 2/N * sum
    let l2 = 0, r2 = 0;
    for (let l = 0; l < 8; l++) {
      const fb = out[l] - h;
      lines[l][idx[l]] = xin + fb;
      idx[l] = (idx[l] + 1) % lens[l];
      if (l & 1) r2 += out[l]; else l2 += out[l];
    }
    wl[i] = amount * l2;
    wr[i] = amount * r2;
  }
  return [wl, wr];
}

/** Gentle "glue" compression on the stereo mix (feed-forward, smoothed gain). */
function glue(L, R, sr, { ratio = 2.2, aboveDb = 8, attack = 0.015, release = 0.25 } = {}) {
  const N = L.length;
  let e = 0, cnt = 0;
  for (let i = 0; i < N; i++) { const v = 0.5 * (L[i] * L[i] + R[i] * R[i]); if (v > 1e-8) { e += v; cnt++; } }
  if (!cnt) return;
  const thr = 10 * Math.log10(e / cnt) + aboveDb;     // compress only the loudest moments
  const aA = Math.exp(-1 / (attack * sr)), aR = Math.exp(-1 / (release * sr));
  let env = 0, gain = 1;
  for (let i = 0; i < N; i++) {
    const v = 0.5 * (L[i] * L[i] + R[i] * R[i]);
    env = v > env ? aA * env + (1 - aA) * v : aR * env + (1 - aR) * v;
    const db = 10 * Math.log10(env + 1e-12);
    const over = db - thr;
    const target = over > 0 ? Math.pow(10, (-over * (1 - 1 / ratio)) / 20) : 1;
    gain += (target - gain) * (target < gain ? 0.02 : 0.0008);
    L[i] *= gain; R[i] *= gain;
  }
}

/** Soft limiter: transparent below the knee, smoothly rounds peaks above it. */
function softLimit(x, knee = 0.75, ceil = 0.95) {
  const room = ceil - knee;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > knee) x[i] = Math.sign(x[i]) * (knee + room * Math.tanh((a - knee) / room));
  }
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
  const lastEnd = notes.length ? Math.max(...notes.map((n) => n.start + n.dur)) : 0;
  const endT = notes.length ? lastEnd + 2.2 : 1;
  const N = Math.ceil(endT * sr);
  const L = new Float32Array(N), R = new Float32Array(N);
  const trackIds = [...new Set((arr.tracks ?? []).map((t) => t.id))];
  const leadId = (arr.tracks ?? []).find((t) => t.role === 'lead')?.id ?? trackIds[0];
  const instFor = (id, i) => options.instruments?.[id] ?? INSTRUMENTS[i % 4];

  // stereo picture: lead in the centre, other parts spread alternately left/right, bass centred
  let side = 0;
  const pans = new Map();
  for (const [i, id] of trackIds.entries()) {
    if (id === leadId || instFor(id, i) === 'bass') { pans.set(id, 0); continue; }
    const k = side++;
    pans.set(id, (k % 2 ? 1 : -1) * Math.min(0.6, 0.35 + 0.12 * Math.floor(k / 2)));
  }

  trackIds.forEach((id, i) => {
    let mine = notes.filter((n) => n.track === id).sort((a, b) => a.start - b.start);
    if (!mine.length) return;
    const inst = instFor(id, i);
    // even out note-to-note loudness inside a phrase (keeps the shape, removes jumps)
    mine = mine.map((n, k) => {
      const p = mine[k - 1], q = mine[k + 1];
      const near = (o) => o && Math.abs(o.start - n.start) < 1.5;
      const vs = [n.vel ?? 0.8, near(p) ? p.vel ?? 0.8 : null, near(q) ? q.vel ?? 0.8 : null].filter((v) => v != null);
      const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
      return { ...n, vel: 0.6 * (n.vel ?? 0.8) + 0.4 * avg };
    });
    const pan = pans.get(id) ?? 0;
    const gl = Math.cos(((pan + 1) * Math.PI) / 4), gr = Math.sin(((pan + 1) * Math.PI) / 4);
    const partGain = id === leadId ? 1 : 0.72;          // lead a little in front
    const buf = new Float32Array(N);
    const src = options.sources?.[id];
    const useVoice = (mode === 'voice' || mode === 'both') && src;
    // Harsh notes (shouts, screams, cracked or very rough notes) are not played from the
    // recording: the clean instrument plays that note instead, so the result stays pleasant.
    const synthNotes = mode === 'synth' || !useVoice ? mine
      : mode === 'both' ? mine : mine.filter((n) => n.harsh);
    if (synthNotes.length) {
      const sb = new Float32Array(N);
      for (let k = 0; k < synthNotes.length; k++) {
        const n = synthNotes[k];
        // very short notes sound like clicks: let them ring to 120 ms, but only into silence
        const next = synthNotes[k + 1];
        const room = next ? next.start - n.start : Infinity;
        addSynthNote(sb, sr, n, inst, Math.max(n.dur, Math.min(0.12, room)));
      }
      lowpass(sb, sr, TONE_HZ[inst] ?? 5000);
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
      lowpass(vb, sr, TONE_HZ.voice);
      for (let k = 0; k < N; k++) buf[k] += vb[k];
    }
    for (let k = 0; k < N; k++) { L[k] += partGain * gl * buf[k]; R[k] += partGain * gr * buf[k]; }
  });

  // room
  const mono = new Float32Array(N);
  for (let k = 0; k < N; k++) mono[k] = 0.5 * (L[k] + R[k]);
  const [wl, wr] = reverb(mono, sr, reverbAmt);
  for (let k = 0; k < N; k++) { L[k] += wl[k]; R[k] += wr[k]; }

  // master: remove DC/rumble, glue compression, soft limiting, fades, -1 dBFS peak
  for (const ch of [L, R]) {
    let prevX = 0, prevY = 0;
    for (let k = 0; k < N; k++) {
      const y = ch[k] - prevX + 0.996 * prevY;
      prevX = ch[k]; prevY = y; ch[k] = y;
    }
  }
  glue(L, R, sr);
  let peak = 0;
  for (const ch of [L, R]) for (let k = 0; k < N; k++) peak = Math.max(peak, Math.abs(ch[k]));
  if (peak > 0) {
    // Loudness: aim for a normal listening level (about -12 dBFS RMS while music plays) instead
    // of letting the single loudest peak decide. The soft limiter rounds the few peaks that go
    // over; the push is capped so it never squashes peaks by more than ~9 dB.
    let e = 0, c = 0;
    for (let k = 0; k < N; k++) { const v = 0.5 * (L[k] * L[k] + R[k] * R[k]); if (v > 1e-7) { e += v; c++; } }
    const rmsNow = Math.sqrt(e / Math.max(1, c)) || 1e-9;
    const pre = Math.max(1.15 / peak, Math.min(Math.pow(10, -12 / 20) / rmsNow, 2.8 / peak));
    for (const ch of [L, R]) { for (let k = 0; k < N; k++) ch[k] *= pre; softLimit(ch); }
  }
  const fadeIn = Math.round(0.01 * sr), fadeOutStart = Math.round((lastEnd + 0.6) * sr);
  for (let k = 0; k < N; k++) {
    let g = k < fadeIn ? k / fadeIn : 1;
    if (k > fadeOutStart) g *= Math.max(0, 1 - (k - fadeOutStart) / (N - fadeOutStart));
    L[k] *= g; R[k] *= g;
  }
  peak = 0;
  for (const ch of [L, R]) for (let k = 0; k < N; k++) peak = Math.max(peak, Math.abs(ch[k]));
  const target = Math.pow(10, -1 / 20);
  if (peak > 0) {
    const g = target / peak;
    for (let k = 0; k < N; k++) { L[k] *= g; R[k] *= g; }
  }
  return { left: L, right: R, sr, duration: N / sr };
}
