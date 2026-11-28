// WAV and Standard MIDI File encoders.

import { INSTRUMENTS } from './render.js';

export function encodeWav(channels, sr) {
  const nch = channels.length, n = channels[0].length;
  const buf = new ArrayBuffer(44 + n * nch * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * nch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nch * 2, true); v.setUint16(32, nch * 2, true);
  v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * nch * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

const GM_PROGRAM = { keys: 4, pad: 89, pluck: 25, flute: 73, bass: 33 };

function vlq(n) {
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

/** Type-1 MIDI file, one MIDI track per input track. Times are written at 120 bpm (1 s = 2 beats). */
export function encodeMidi(arr, { instruments = {}, ppq = 480 } = {}) {
  const trackIds = [...new Set(arr.tracks.map((t) => t.id))];
  const tickPerSec = ppq * 2;
  const chunks = [];
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, trackIds.length + 1, (ppq >> 8) & 0xff, ppq & 0xff];
  const wrap = (data) => [0x4d, 0x54, 0x72, 0x6b, ...[24, 16, 8, 0].map((s) => (data.length >> s) & 0xff), ...data];
  // tempo track: 120 bpm = 500000 us/quarter
  chunks.push(wrap([0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x2f, 0]));
  trackIds.forEach((id, i) => {
    const ch = i % 16 === 9 ? 10 : i % 16;
    const name = arr.tracks.find((t) => t.id === id)?.name ?? `Track ${i + 1}`;
    const nameBytes = [...new TextEncoder().encode(name)].slice(0, 120);
    const ev = [];
    for (const n of arr.notes.filter((x) => x.track === id)) {
      const on = Math.round(n.start * tickPerSec), off = Math.round((n.start + n.dur) * tickPerSec);
      const vel = Math.max(1, Math.min(127, Math.round((n.vel ?? 0.8) * 110)));
      const key = Math.max(0, Math.min(127, n.midi));
      ev.push([on, 1, [0x90 | ch, key, vel]], [Math.max(off, on + 1), 0, [0x80 | ch, key, 0]]);
    }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const inst = instruments[id] ?? INSTRUMENTS[i % 4];
    const data = [0, 0xff, 0x03, nameBytes.length, ...nameBytes, 0, 0xc0 | ch, GM_PROGRAM[inst] ?? 0];
    let last = 0;
    for (const [t, , bytes] of ev) { data.push(...vlq(t - last), ...bytes); last = t; }
    data.push(0, 0xff, 0x2f, 0);
    chunks.push(wrap(data));
  });
  return new Uint8Array([...header, ...chunks.flat()]);
}
