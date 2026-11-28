import { ALL_KEYS, NOTE_NAMES } from '../engine/theory.js';
import { demoTakes } from '../engine/demo.js';
import { drawRoll, rollTime, TRACK_COLORS } from './roll.js';
import { startRecording, decodeAudio, toMono, RecorderError } from './recorder.js';

const $ = (s, el = document) => el.querySelector(s);

// ---------------------------------------------------------------- worker RPC
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let rpcId = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const { id, ok, result, error } = e.data;
  const p = pending.get(id);
  pending.delete(id);
  ok ? p.resolve(result) : p.reject(new Error(error));
};
worker.onerror = (e) => setStatus(`Something went wrong in the engine: ${e.message}`, true);
function call(type, payload, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

// ---------------------------------------------------------------- state
const state = { tracks: [], nextId: 0, result: null, audio: null, stale: true };
let audioCtx = null;
const ctx = () => (audioCtx ??= new (window.AudioContext || window.webkitAudioContext)());
// ---- master output: volume (0-300%) -> safety limiter -> speakers
// Above 100% the limiter keeps loud passages from distorting while quiet parts get louder.
let master = null;
let volume = 1;
try {
  const saved = localStorage.getItem('consonance.volume');
  const v = saved === null || saved === '' ? NaN : Number(saved);
  if (Number.isFinite(v) && v > 0 && v <= 3) volume = v;   // never start silent
} catch { /* no storage */ }
let muted = false;
function output() {
  if (!master) {
    const a = ctx();
    const gain = a.createGain();
    const limiter = a.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 1;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    gain.connect(limiter);
    limiter.connect(a.destination);
    master = gain;
    master.gain.value = muted ? 0 : volume;
  }
  return master;
}
function setVolume(v, save = true) {
  volume = Math.max(0, Math.min(3, v));
  const pct = Math.round(volume * 100);
  $('#opt-volume').value = String(pct);
  const out = $('#volume-val');
  out.textContent = `${pct}%`;
  out.classList.toggle('boost', pct > 100);
  if (master) master.gain.setTargetAtTime(muted ? 0 : volume, ctx().currentTime, 0.02);
  $('#btn-mute').textContent = muted || volume === 0 ? '🔇' : '🔊';
  $('#btn-mute').setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  if (save) { try { localStorage.setItem('consonance.volume', String(volume)); } catch { /* ignore */ } }
}
$('#opt-volume').addEventListener('input', (e) => { muted = false; setVolume(Number(e.target.value) / 100); });
$('#btn-mute').addEventListener('click', () => { muted = !muted; setVolume(volume, false); });
setVolume(volume, false);

/** Play a buffer through the master output; `level` scales just this sound. */
function connectOut(node, level = 1) {
  if (level === 1) { node.connect(output()); return; }
  const g = ctx().createGain();
  g.gain.value = level;
  node.connect(g);
  g.connect(output());
}
/** Recordings are often quiet: preview them at a normal level (peak at -1 dBFS, up to +24 dB). */
function previewLevel(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) { const v = Math.abs(samples[i]); if (v > peak) peak = v; }
  return peak > 0 ? Math.min(16, 0.89 / peak) : 1;
}

// Browsers only let audio start from a click/tap: create and wake the audio engine on the
// first interaction so recording, metering and playback all work (Safari/iOS especially).
const unlockAudio = () => { const a = ctx(); if (a.state !== 'running') a.resume().catch(() => {}); };
for (const ev of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(ev, unlockAudio, { capture: true, passive: true });

const PALETTE_DESC = {
  strict: 'Only major and minor chords and bare fifths. The safest, plainest result.',
  balanced: 'Adds sus, 6th and 7th chords, the colours most pop songs use.',
  rich: 'Adds maj7, add9 and 9th chords for a jazzier sound.',
};

function setStatus(msg, error = false) {
  const el = $('#status');
  el.textContent = msg;
  el.classList.toggle('error', error);
}

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const colorOf = (trackId) => state.tracks.find((t) => t.id === trackId)?.color ?? '#888';

// ---------------------------------------------------------------- takes
async function addTake(name, samples, sr) {
  const id = state.nextId++;
  const track = {
    id, name, samples, sr, analysis: null,
    inst: ['keys', 'pad', 'pluck', 'flute'][state.tracks.length % 4],
    lead: state.tracks.length === 0, locked: false, muted: false,
    color: TRACK_COLORS[id % TRACK_COLORS.length],
  };
  state.tracks.push(track);
  await analyzeTrack(track);
}

async function analyzeTrack(track) {
  track.analysis = null;
  track.error = null;
  markStale();
  renderTracks();
  try {
    const copy = track.samples.slice();
    const res = await call('analyze', { id: track.id, samples: copy, sr: track.sr, denoise: $('#opt-denoise').checked }, [copy.buffer]);
    track.analysis = res.analysis;
    track.cleaned = res.cleaned;
  } catch (err) {
    track.error = err.message;
  }
  renderTracks();
}

$('#opt-denoise').addEventListener('change', async () => {
  stopAll();
  for (const t of state.tracks) await analyzeTrack(t);
});

function describeTake(t) {
  if (t.error) return `Could not analyse: ${t.error}`;
  if (!t.analysis) return 'Listening for notes…';
  const a = t.analysis;
  if (!a.notes.length) return `${fmtTime(a.duration)} · no clear notes found. Try singing closer to the mic.`;
  const cents = Math.round(a.tuning * 100);
  const tune = Math.abs(cents) >= 8 ? ` · ${Math.abs(cents)} cents ${cents < 0 ? 'flat' : 'sharp'}` : '';
  const low = Math.min(...a.notes.map((n) => n.midi)), high = Math.max(...a.notes.map((n) => n.midi));
  const nm = (m) => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
  let extra = '';
  if (a.noise && a.noise.removedDb >= 1.5) {
    extra += ` · background noise removed (${a.noise.removedDb.toFixed(0)} dB quieter${a.noise.hum ? `, incl. ${a.noise.hum} Hz hum` : ''})`;
  }
  if (a.harshNotes) extra += ` · ${a.harshNotes} shouted/rough note${a.harshNotes > 1 ? 's' : ''}`;
  return `${fmtTime(a.duration)} · ${a.notes.length} notes · ${nm(low)}–${nm(high)}${tune}${extra}`;
}

function renderTracks() {
  const list = $('#track-list');
  list.innerHTML = '';
  $('#empty-tracks').hidden = state.tracks.length > 0;
  for (const t of state.tracks) {
    const li = $('#track-tpl').content.firstElementChild.cloneNode(true);
    li.classList.toggle('analyzing', !t.analysis && !t.error);
    li.classList.toggle('muted', t.muted);
    $('.swatch', li).style.background = t.color;
    const name = $('.t-name', li);
    name.value = t.name;
    name.addEventListener('change', () => { t.name = name.value || `Take ${t.id + 1}`; markStale(); });
    $('.t-meta', li).textContent = describeTake(t);
    const lead = $('.t-lead', li);
    lead.checked = t.lead;
    lead.addEventListener('change', () => { state.tracks.forEach((x) => (x.lead = x === t)); markStale(); });
    const inst = $('.t-inst', li);
    inst.value = t.inst;
    inst.addEventListener('change', () => { t.inst = inst.value; markStale(); });
    const lock = $('.t-lock', li);
    lock.checked = t.locked;
    lock.addEventListener('change', () => { t.locked = lock.checked; markStale(); });
    const mute = $('.t-mute', li);
    mute.checked = t.muted;
    mute.addEventListener('change', () => { t.muted = mute.checked; li.classList.toggle('muted', t.muted); markStale(); });
    const raw = $('.t-raw', li);
    raw.checked = !!t.raw;
    raw.addEventListener('change', () => { t.raw = raw.checked; stopAll(); });
    $('.t-play', li).addEventListener('click', (e) => playTake(t, e.currentTarget));
    $('.t-del', li).addEventListener('click', () => {
      stopAll();
      state.tracks = state.tracks.filter((x) => x !== t);
      if (t.lead && state.tracks[0]) state.tracks[0].lead = true;
      call('forget', { id: t.id });
      markStale();
      renderTracks();
    });
    list.appendChild(li);
    if (t.analysis) {
      requestAnimationFrame(() => drawRoll($('.t-roll', li), {
        notes: t.analysis.notes, contour: t.analysis.contour, duration: t.analysis.duration,
        colorOf: () => t.color, compact: true,
      }));
    }
  }
  const ready = state.tracks.filter((t) => t.analysis && t.analysis.notes.length && !t.muted).length;
  $('#btn-merge').disabled = ready === 0 || state.tracks.some((t) => !t.analysis && !t.error);
  $('#btn-merge').textContent = ready > 1 ? `Merge ${ready} takes` : 'Merge my takes';
}

// ---------------------------------------------------------------- playback
let playing = null; // { sources, button, start, offset, raf }
function stopAll() {
  if (!playing) return;
  for (const s of playing.sources) { try { s.stop(); } catch {} }
  cancelAnimationFrame(playing.raf);
  if (playing.button) playing.button.textContent = playing.label;
  playing = null;
  drawResult();
}

function bufferFrom(channels, sr) {
  const b = ctx().createBuffer(channels.length, channels[0].length, sr);
  channels.forEach((c, i) => b.copyToChannel(c, i));
  return b;
}

function playTake(t, button) {
  const was = playing?.button === button;
  stopAll();
  if (was) return;
  const src = ctx().createBufferSource();
  const data = t.raw || !t.cleaned ? t.samples : t.cleaned;
  src.buffer = bufferFrom([data], t.sr);
  connectOut(src, previewLevel(data));
  src.onended = () => { if (playing?.sources[0] === src) stopAll(); };
  src.start();
  playing = { sources: [src], button, label: '▶' };
  button.textContent = '■';
}

function playResult(from = 0) {
  stopAll();
  if (!state.audio) return;
  const { left, right, sr } = state.audio;
  const src = ctx().createBufferSource();
  src.buffer = bufferFrom([left, right], sr);
  connectOut(src);
  src.start(0, from);
  const btn = $('#btn-play');
  playing = { sources: [src], button: btn, label: '▶ Play', start: ctx().currentTime, offset: from };
  btn.textContent = '■ Stop';
  src.onended = () => { if (playing?.sources[0] === src) stopAll(); };
  const tick = () => {
    if (!playing || playing.sources[0] !== src) return;
    drawResult(playing.offset + ctx().currentTime - playing.start);
    playing.raf = requestAnimationFrame(tick);
  };
  tick();
}

// ---------------------------------------------------------------- input: files, mic, demo
async function decode(arrayBuffer) {
  const buf = await decodeAudio(ctx(), arrayBuffer);
  return { samples: toMono(buf), sr: buf.sampleRate };
}

$('#file-input').addEventListener('change', async (e) => {
  for (const file of e.target.files) {
    try {
      setStatus(`Reading ${file.name}…`);
      const { samples, sr } = await decode(await file.arrayBuffer());
      await addTake(file.name.replace(/\.[^.]+$/, ''), samples, sr);
      setStatus('');
    } catch {
      setStatus(`Couldn't read ${file.name}. Try a WAV, MP3, M4A or OGG file.`, true);
    }
  }
  e.target.value = '';
});

$('#btn-demo').addEventListener('click', async () => {
  stopAll();
  const sr = ctx().sampleRate;
  for (const d of demoTakes(sr)) await addTake(d.name, d.samples, sr);
});

let rec = null;
function showRecorder(on) {
  $('#recorder').hidden = !on;
  $('#btn-record').disabled = on;
  $('#btn-stop').disabled = false;
  if (!on) $('#meter-bar').style.width = '0';
}

$('#btn-record').addEventListener('click', async () => {
  if (rec) return;
  stopAll();
  const ac = ctx();
  if (ac.state !== 'running') ac.resume().catch(() => {});   // inside the click: allowed
  setStatus('Waiting for the microphone…');
  rec = { starting: true };
  let session;
  try {
    let level = 0;
    session = await startRecording(ac, { onLevel: (pk) => { level = Math.max(pk, level * 0.85); } });
    rec = { session, along: [], timer: 0 };
    setStatus('');
    if ($('#opt-playalong').checked) {
      for (const t of state.tracks.filter((x) => !x.muted)) {
        try {
          const s = ac.createBufferSource();
          const data = t.cleaned ?? t.samples;
          s.buffer = bufferFrom([data], t.sr);
          connectOut(s, previewLevel(data));
          s.start();
          rec.along.push(s);
        } catch { /* play-along is optional */ }
      }
    }
    const t0 = performance.now();
    showRecorder(true);
    rec.timer = setInterval(() => {
      $('#meter-bar').style.width = `${Math.min(100, level * 140)}%`;
      $('#rec-time').textContent = fmtTime((performance.now() - t0) / 1000);
      level *= 0.85;
    }, 60);
  } catch (err) {
    rec = null;
    showRecorder(false);
    setStatus(err instanceof RecorderError ? err.message : `Recording failed: ${err?.message ?? err}`, true);
  }
});

$('#btn-stop').addEventListener('click', async () => {
  if (!rec?.session) return;
  const { session, along, timer } = rec;
  $('#btn-stop').disabled = true;
  clearInterval(timer);
  along.forEach((s) => { try { s.stop(); } catch { /* ignore */ } });
  setStatus('Finishing the recording…');
  try {
    const { samples, sr } = await session.stop();
    rec = null;
    showRecorder(false);
    setStatus('');
    await addTake(`Take ${state.nextId + 1}`, samples, sr);
  } catch (err) {
    rec = null;
    showRecorder(false);
    setStatus(err instanceof RecorderError ? err.message : `Recording failed: ${err?.message ?? err}`, true);
  }
});

// ---------------------------------------------------------------- settings
const keySel = $('#opt-key');
for (const k of ALL_KEYS) keySel.add(new Option(k, k));
const settings = () => ({
  palette: document.querySelector('input[name="palette"]:checked').value,
  key: keySel.value,
  snapToKey: $('#opt-snap').checked,
  quantize: Number($('#opt-quant').value),
  allowTranspose: $('#opt-transpose').checked,
  allowDilate: $('#opt-dilate').checked,
  allowShift: $('#opt-shift').checked,
  tidy: $('#opt-tidy').checked,
});
const updatePaletteDesc = () => ($('#palette-desc').textContent = PALETTE_DESC[settings().palette]);
updatePaletteDesc();
document.querySelectorAll('input[name="palette"]').forEach((r) => r.addEventListener('change', () => { updatePaletteDesc(); markStale(); }));
for (const id of ['#opt-key', '#opt-snap', '#opt-quant', '#opt-transpose', '#opt-dilate', '#opt-shift', '#opt-tidy', '#opt-mode']) {
  $(id).addEventListener('change', markStale);
}
$('#opt-reverb').addEventListener('input', (e) => { $('#reverb-val').textContent = `${e.target.value}%`; markStale(); });

function markStale() {
  state.stale = true;
  if (state.result) setStatus('Settings changed. Merge again to hear the update.');
}

// ---------------------------------------------------------------- merge
$('#btn-merge').addEventListener('click', async () => {
  stopAll();
  const btn = $('#btn-merge');
  btn.disabled = true;
  try {
    setStatus('Judging the best way to fit your takes together…');
    const tracks = state.tracks.filter((t) => t.analysis).map((t) => ({
      id: t.id, name: t.name, notes: t.analysis.notes, tuning: t.analysis.tuning,
      lead: t.lead, locked: t.locked, muted: t.muted,
    }));
    const result = await call('arrange', { tracks, settings: settings() });
    if (result.empty) {
      setStatus(result.message, true);
      $('#result').hidden = true;
      return;
    }
    state.result = result;
    setStatus('Rendering audio…');
    const instruments = Object.fromEntries(state.tracks.map((t) => [t.id, t.inst]));
    state.audio = await call('render', {
      mode: $('#opt-mode').value, instruments, reverb: Number($('#opt-reverb').value) / 100,
    });
    state.stale = false;
    setStatus('');
    showResult();
    playResult(0);
  } catch (err) {
    setStatus(`Something went wrong: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
});

function drawResult(playhead = null) {
  const r = state.result;
  if (!r) return;
  drawRoll($('#roll'), { notes: r.notes, ghosts: r.ghosts, colorOf, playhead, grid: r.grid, duration: state.audio?.left.length / state.audio?.sr });
}

const semis = (t) => {
  if (!t) return null;
  const oct = Math.abs(t) % 12 === 0 ? `${Math.abs(t) / 12} octave${Math.abs(t) > 12 ? 's' : ''}` : `${Math.abs(t)} semitone${Math.abs(t) > 1 ? 's' : ''}`;
  return `transposed ${t > 0 ? 'up' : 'down'} ${oct}`;
};

function showResult() {
  const r = state.result;
  $('#result').hidden = false;
  const pct = (v) => `${Math.round(v * 100)}%`;
  const harmonyPct = (h) => Math.round(((h + 1) / 2) * 100);
  const kept = r.tracks.reduce((s, t) => s + t.notesOut, 0), total = r.tracks.reduce((s, t) => s + t.notesIn, 0);
  $('#stats').innerHTML = `
    <div class="stat"><b>${r.key.name}</b><span>key${r.detectedKey !== r.key.name ? ` (heard ${r.detectedKey})` : ''}</span></div>
    <div class="stat"><b>${r.bpm ? `${r.bpm} bpm` : '—'}</b><span>${r.grid ? `${r.grid.meter}/4, ${r.grid.sub === 3 ? 'triplet' : 'straight'} feel` : 'tempo of the lead'}</span></div>
    <div class="stat good"><b>${pct(r.stats.after.allowedFraction)}</b><span>of moments are good chords (was ${pct(r.stats.before.allowedFraction)})</span></div>
    <div class="stat"><b>${harmonyPct(r.stats.after.harmony)}/100</b><span>harmony score (was ${harmonyPct(r.stats.before.harmony)})</span></div>
    <div class="stat"><b>${kept}/${total}</b><span>of your notes used</span></div>`;

  $('#legend').innerHTML = r.tracks.map((t) => `<span><i style="background:${colorOf(t.id)}"></i>${escapeHtml(t.name)}</span>`).join('')
    + (r.ghosts.length ? '<span><i class="cut"></i>cut to avoid a clash</span>' : '')
    + (r.grid ? '<span>thin lines = beats, darker lines = bar starts</span>' : '');

  const leadShift = r.tracks[0].shift;
  $('#decisions').innerHTML = r.tracks.map((t) => {
    const parts = [];
    if (t.role === 'lead') parts.push('kept as the lead');
    const tr = semis(t.transpose); if (tr) parts.push(tr);
    if (Math.abs(t.dilate - 1) > 0.01) parts.push(`tempo changed ${t.dilate > 1 ? 'slower' : 'faster'} (×${(1 / t.dilate).toFixed(2)} speed)`);
    const rel = t.shift - leadShift;
    if (t.role !== 'lead' && Math.abs(rel) > 0.02) parts.push(`moved ${Math.abs(rel).toFixed(2)} s ${rel > 0 ? 'later' : 'earlier'}`);
    if (Math.abs(t.tuningCents) >= 8) parts.push(`retuned ${Math.abs(t.tuningCents)} cents ${t.tuningCents < 0 ? 'up' : 'down'}`);
    if (t.snapped) parts.push(`${t.snapped} note${t.snapped > 1 ? 's' : ''} moved into the key`);
    const td = t.tidy;
    if (td) {
      if (td.messy) parts.push(`sounded messy (${td.why.join(', ')}), so the phrasing was smoothed`);
      if (td.softened) parts.push(`${td.softened} shouted/rough note${td.softened > 1 ? 's' : ''} softened${$('#opt-mode').value !== 'synth' ? ' and played by the instrument instead' : ''}`);
      if (td.folded) parts.push(`${td.folded} note${td.folded > 1 ? 's' : ''} moved by an octave into a comfortable range`);
      if (td.merged) parts.push(`${td.merged} broken-up note${td.merged > 1 ? 's' : ''} joined`);
      if (td.dropped) parts.push(`${td.dropped} glitch${td.dropped > 1 ? 'es' : ''} removed`);
    }
    if (t.quantized) parts.push(`${t.quantized} note${t.quantized > 1 ? 's' : ''} ${t.autoQuantized ? 'gently ' : ''}tightened to the beat`);
    if (t.trimmed) parts.push(`${t.trimmed} shortened`);
    if (t.dropped) parts.push(`${t.dropped} left out`);
    if (parts.length === (t.role === 'lead' ? 1 : 0)) parts.push(t.role === 'lead' ? 'no changes needed' : 'fits as recorded');
    return `<li><b style="color:${colorOf(t.id)}">${escapeHtml(t.name)}</b>: ${parts.join(', ')}.</li>`;
  }).join('');

  $('#rhythm-summary').textContent = r.rhythm?.summary ? `(${r.rhythm.summary})` : '';
  $('#rhythm-steps').innerHTML = (r.rhythm?.steps ?? []).map((st) => `<li><b>${escapeHtml(st.title)}</b><p>${escapeHtml(st.text)}</p>`
    + (st.details?.length ? `<ul>${st.details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : '') + '</li>').join('');

  const nameOf = (id) => r.tracks.find((t) => t.id === id)?.name ?? '';
  $('#cuts').hidden = r.removed.length === 0;
  $('#cut-list').innerHTML = r.removed.map((x) =>
    `<li>${fmtTime(x.at)}.${String(Math.floor((x.at % 1) * 10))} · ${escapeHtml(nameOf(x.track))}: ${x.action} (${escapeHtml(x.reason)})</li>`).join('');
  drawResult();
  $('#result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

$('#btn-play').addEventListener('click', () => (playing?.button === $('#btn-play') ? stopAll() : playResult(0)));
$('#roll').addEventListener('click', (e) => {
  if (!state.audio) return;
  const dur = state.audio.left.length / state.audio.sr;
  playResult(rollTime($('#roll'), e.clientX, dur));
});
window.addEventListener('resize', () => { drawResult(); renderTracks(); });

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
$('#btn-wav').addEventListener('click', async () => {
  if (!state.audio) return;
  const { left, right, sr } = state.audio;
  const { bytes } = await call('exportWav', { left: left.slice(), right: right.slice(), sr });
  download(bytes, 'consonance-merge.wav', 'audio/wav');
});
$('#btn-midi').addEventListener('click', async () => {
  const instruments = Object.fromEntries(state.tracks.map((t) => [t.id, t.inst]));
  const res = await call('exportMidi', { instruments });
  if (res) download(res.bytes, 'consonance-merge.mid', 'audio/midi');
});
$('#btn-json').addEventListener('click', () => {
  const r = state.result;
  if (!r) return;
  const report = { key: r.key.name, bpm: r.bpm, grid: r.grid, rhythm: r.rhythm, settings: r.settings, stats: r.stats, tracks: r.tracks, removed: r.removed, notes: r.notes };
  download(JSON.stringify(report, null, 2), 'consonance-report.json', 'application/json');
});

renderTracks();
