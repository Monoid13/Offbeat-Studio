// Piano-roll drawing on a canvas.

export const TRACK_COLORS = ['#2a9d8f', '#e76f51', '#7b61ff', '#d9971e', '#3a86ff', '#c2477a'];

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function setup(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/**
 * opts: { notes, ghosts, duration, colorOf(track), playhead, contour, compact }
 * ghosts = notes (original extents) that were cut, drawn dashed.
 */
export function drawRoll(canvas, opts) {
  const { ctx, w, h } = setup(canvas);
  if (w <= 0 || h <= 0) return;
  const notes = opts.notes ?? [];
  const all = notes.concat(opts.ghosts ?? []);
  const contourPts = (opts.contour ?? []).filter((p) => p[1] != null);
  ctx.clearRect(0, 0, w, h);
  if (!all.length && !contourPts.length) return;
  const pitches = all.map((n) => n.midi).concat(contourPts.map((p) => p[1]));
  const lo = Math.floor(Math.min(...pitches)) - 2, hi = Math.ceil(Math.max(...pitches)) + 2;
  const dur = opts.duration ?? Math.max(1, ...all.map((n) => n.start + n.dur));
  const pad = opts.compact ? 0 : 36;
  const x = (t) => pad + (t / dur) * (w - pad - 6);
  const rowH = (h - 8) / (hi - lo + 1);
  const y = (m) => 4 + (hi - m) * rowH;

  if (!opts.compact) {
    ctx.fillStyle = css('--roll-grid');
    for (let m = lo; m <= hi; m++) {
      if ([1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12)) ctx.fillRect(pad, y(m), w - pad, rowH);
    }
    ctx.fillStyle = css('--muted');
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (let m = lo; m <= hi; m++) if (m % 12 === 0) ctx.fillText(`C${m / 12 - 1}`, 4, y(m) + rowH / 2);
    // seconds
    ctx.strokeStyle = css('--line');
    ctx.lineWidth = 1;
    const step = dur > 60 ? 10 : dur > 20 ? 5 : 1;
    for (let t = 0; !opts.grid && t < dur; t += step) {
      ctx.beginPath(); ctx.moveTo(x(t) + 0.5, 0); ctx.lineTo(x(t) + 0.5, h); ctx.stroke();
    }
  }

  // beat grid: faint sub-beats, beats, and stronger bar lines
  if (opts.grid && !opts.compact) {
    const { beat, sub, phase, meter, barStart } = opts.grid;
    const g = beat / sub;
    let t = phase - Math.ceil(phase / g) * g;
    for (; t < dur; t += g) {
      if (t < 0) continue;
      const onBeat = Math.abs(((t - phase) / beat) - Math.round((t - phase) / beat)) < 1e-3;
      const beatIdx = Math.round((t - barStart) / beat);
      const onBar = onBeat && ((beatIdx % meter) + meter) % meter === 0;
      ctx.strokeStyle = css(onBar ? '--muted' : '--line');
      ctx.globalAlpha = onBar ? 0.55 : onBeat ? 0.9 : 0.35;
      ctx.lineWidth = onBar ? 1.5 : 1;
      ctx.beginPath(); ctx.moveTo(x(t) + 0.5, 0); ctx.lineTo(x(t) + 0.5, h); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  if (contourPts.length) {
    ctx.strokeStyle = css('--muted');
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let prevT = -1;
    for (const [t, m] of contourPts) {
      const px = x(t), py = y(m) + rowH / 2;
      if (t - prevT > 0.05) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      prevT = t;
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  const r = Math.max(0, Math.min(3, rowH / 2 - 1));
  for (const g of opts.ghosts ?? []) {
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = opts.colorOf(g.track);
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x(g.start), y(g.midi) + 1, Math.max(2, x(g.start + g.dur) - x(g.start)), Math.max(2, rowH - 2));
    ctx.setLineDash([]);
  }
  for (const n of notes) {
    ctx.fillStyle = opts.colorOf(n.track);
    const nx = x(n.start), nw = Math.max(2, x(n.start + n.dur) - nx);
    ctx.globalAlpha = 0.55 + 0.45 * (n.vel ?? 1);
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(nx, y(n.midi) + 1, nw, Math.max(2, rowH - 2), r) : ctx.rect(nx, y(n.midi) + 1, nw, Math.max(2, rowH - 2));
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  if (opts.playhead != null && opts.playhead >= 0) {
    ctx.strokeStyle = css('--ink');
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x(opts.playhead), 0); ctx.lineTo(x(opts.playhead), h); ctx.stroke();
  }
  return { x, dur, pad };
}

/** Convert a click x position on the roll back to seconds. */
export function rollTime(canvas, clientX, dur, pad = 36) {
  const rect = canvas.getBoundingClientRect();
  const px = clientX - rect.left;
  return Math.max(0, Math.min(dur, ((px - pad) / (rect.width - pad - 6)) * dur));
}
