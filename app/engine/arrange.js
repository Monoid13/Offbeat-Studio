// The "judge": decide which actions to apply to each track so the tracks sound best together.

import { transformTrack, snapToKey, quantize, enforceMonophonic, register } from './actions.js';
import { estimateKey, keyFit, pcHistogram, parseKey, keyName, allowedTable, pcMask } from './theory.js';
import { harmonicScore, rhythmScore, slices, arrangementStats, onsetOffsets } from './score.js';
import { resolveClashes, verifyAllowed } from './resolve.js';
import { tidyTrack } from './tidy.js';
import { analyzeRhythm, onsetMatches } from './rhythm.js';
import { rhythmStory } from './story.js';

export const DEFAULT_SETTINGS = {
  palette: 'balanced',     // strict | balanced | rich
  key: 'auto',             // 'auto' or e.g. 'D minor'
  snapToKey: true,
  quantize: 0.35,          // 0 (off) .. 1 (fully on the grid); a gentle pull by default
  allowTranspose: true,
  allowDilate: true,
  allowShift: true,
  maxShift: 30,            // seconds
  tidy: true,              // clean up shouted / screamed / erratic takes
};

const byStart = (a, b) => a.start - b.start;
const totalDur = (ns) => ns.reduce((s, n) => s + n.dur, 0);

function chordFit(placed, cand, palette) {
  const { table } = allowedTable(palette);
  let good = 0, multi = 0;
  for (const s of slices(placed.concat(cand))) {
    if (s.notes.length < 2) continue;
    const d = s.t1 - s.t0;
    multi += d;
    if (table[pcMask(s.notes.map((n) => n.midi))]) good += d;
  }
  return multi ? good / multi : 1;
}

/** Evaluate one candidate placement of a track against what is already placed. */
export function scoreCandidate(placed, cand, key, palette) {
  const h = harmonicScore(placed, cand);
  const cov = Math.min(1, h.overlap / Math.max(0.5, 0.5 * Math.min(totalDur(cand), totalDur(placed))));
  const kf = keyFit(pcHistogram(cand), key);
  const cf = chordFit(placed, cand, palette);
  const rh = rhythmScore(placed, cand);
  const total = 0.9 * cf * cov + 0.6 * h.score * cov + 0.4 * kf + 0.25 * rh * cov + 0.15 * cov;
  return { total, harmony: h.score, coverage: cov, keyFit: kf, chordFit: cf, rhythm: rh };
}

const span = (ns) => (ns.length ? ns[ns.length - 1].start - ns[0].start : 0);

function dilationCandidates(beatRef, beatX, refNotes, xNotes, allow) {
  const out = [1];
  if (!allow) return out;
  const add = (d) => {
    if (d >= 0.5 && d <= 2 && Math.abs(d - 1) > 0.04 && out.every((x) => Math.abs(x - d) > 0.03)) out.push(d);
  };
  if (beatRef && beatX) for (const m of [0.5, 1, 2]) add((beatRef / beatX) * m);
  // fallback: make both takes last equally long (onset to onset)
  if (refNotes.length >= 4 && xNotes.length >= 4 && span(xNotes) > 0) add(span(refNotes) / span(xNotes));
  return out;
}

function transposeCandidates(notes, key, allow) {
  if (!allow) return [0];
  const h = pcHistogram(notes);
  const ranked = [];
  for (let t = -6; t <= 6; t++) {
    const shifted = new Float64Array(12);
    for (let i = 0; i < 12; i++) shifted[(i + t + 12) % 12] = h[i];
    ranked.push([t, keyFit(shifted, key) - 0.004 * Math.abs(t)]);
  }
  ranked.sort((a, b) => b[1] - a[1]);
  const base = ranked.slice(0, 3).map(([t]) => t);
  const reg = register(notes);
  const out = [];
  for (const t of base) {
    // octave variants change register (muddy low thirds, unisons with the lead), not harmony
    for (const oct of [0, -12, 12]) {
      const r = reg + t + oct;
      if (oct === 0 || (r >= 36 && r <= 88)) out.push(t + oct);
    }
  }
  return [...new Set(out)];
}

/**
 * Arrange analysed tracks.
 * tracks: [{ id, name, notes, lead?, locked?, muted? }]
 */
export function arrange(tracks, userSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...userSettings };
  const palette = settings.palette;
  let usable = tracks.filter((t) => !t.muted && t.notes && t.notes.length);
  const tidyReports = {};
  if (settings.tidy) {
    usable = usable.map((t) => {
      const r = tidyTrack(t.notes);
      tidyReports[t.id] = r.report;
      return { ...t, notes: r.notes };
    }).filter((t) => t.notes.length);
  }
  if (!usable.length) {
    return { empty: true, message: 'No pitched notes were found. Try singing, humming or playing a melody closer to the microphone.',
      notes: [], tracks: [], removed: [], settings };
  }

  // lead = the user's choice, otherwise the first track; the rest keep their order
  const ordered = [...usable].sort((a, b) => (b.lead ? 1 : 0) - (a.lead ? 1 : 0));
  const lead = ordered[0];

  const forcedKey = parseKey(settings.key);
  const leadKey = estimateKey(pcHistogram(lead.notes));
  const key = forcedKey ?? leadKey;

  const report = [];
  const weights = {};

  // ---- lead track: only moved into a user-chosen key, never shifted or stretched
  let leadT = 0;
  if (forcedKey && settings.allowTranspose && !lead.locked) {
    leadT = transposeCandidates(lead.notes, key, true).filter((t) => Math.abs(t) <= 6)[0] ?? 0;
  }
  let leadNotes = enforceMonophonic(transformTrack(lead.notes, { transpose: leadT }));
  let snappedLead = 0;
  if (settings.snapToKey) ({ notes: leadNotes, changed: snappedLead } = snapToKey(leadNotes, key));
  const leadRhythm = analyzeRhythm(leadNotes, { fallback: settings.tidy });
  const beatRef = leadRhythm.beat ?? null;
  const rhythmLog = { lead: { id: lead.id, name: lead.name, ...leadRhythm }, takes: [] };
  weights[lead.id] = 3;
  report.push({ id: lead.id, name: lead.name, role: 'lead', shift: 0, dilate: 1, transpose: leadT,
    snapped: snappedLead, tuningCents: Math.round((lead.tuning ?? 0) * 100), beat: beatRef });
  let placed = leadNotes.slice().sort(byStart);
  const perTrack = new Map([[lead.id, leadNotes]]);

  // ---- every other track: search transpose x dilate x shift
  ordered.slice(1).forEach((track, idx) => {
    const xr = analyzeRhythm(track.notes, { fallback: false });
    const beatX = xr.beat ?? null;
    const perD = new Map();   // dilation -> best score, and every start offset tried with it
    const locked = !!track.locked;
    const D = locked ? [1] : dilationCandidates(beatRef, beatX, leadNotes, track.notes, settings.allowDilate);
    const T = locked ? [0] : transposeCandidates(track.notes, key, settings.allowTranspose);
    let best = null;
    for (const d of D) {
      const base = transformTrack(track.notes, { dilate: d });
      let O = [0];
      if (settings.allowShift && !locked) {
        O = [0, ...onsetOffsets(placed, base, { maxOffset: settings.maxShift })];
        const placedEnd = Math.max(...placed.map((n) => n.start + n.dur));
        O.push(placedEnd + (beatRef ?? 0.5));          // "take turns" option: play after
        O = [...new Set(O.map((o) => Math.round(o * 1000) / 1000))];
      }
      for (const t of T) {
        for (const o of O) {
          let cand = enforceMonophonic(transformTrack(track.notes, { shift: o, dilate: d, transpose: t }));
          let snapped = 0;
          if (settings.snapToKey) ({ notes: cand, changed: snapped } = snapToKey(cand, key));
          const s = scoreCandidate(placed, cand, key, palette);
          const total = s.total - 0.01 * Math.abs(t) - 0.25 * Math.abs(Math.log2(d)) - (o !== 0 ? 0.02 : 0);
          if (!best || total > best.total) best = { total, d, t, o, cand, snapped, s };
          const pd = perD.get(d) ?? { d, best: -Infinity, offsets: new Map() };
          pd.best = Math.max(pd.best, total);
          pd.offsets.set(o, Math.max(pd.offsets.get(o) ?? -Infinity, total));
          perD.set(d, pd);
        }
      }
    }
    weights[track.id] = 1.5 / (1 + 0.25 * idx);
    const chosenD = perD.get(best.d);
    rhythmLog.takes.push({
      id: track.id, name: track.name, locked, rhythm: xr,
      tempos: [...perD.values()].map((x) => ({ dilate: x.d, score: x.best })).sort((a, b) => b.score - a.score),
      offsets: [...chosenD.offsets.entries()].map(([o, sc]) => ({ shift: o, score: sc })).sort((a, b) => b.score - a.score).slice(0, 4),
      chosen: { dilate: best.d, shift: best.o },
      together: { before: onsetMatches(placed, track.notes), after: onsetMatches(placed, best.cand) },
    });
    perTrack.set(track.id, best.cand);
    placed = placed.concat(best.cand).sort(byStart);
    report.push({ id: track.id, name: track.name, role: 'harmony', shift: best.o, dilate: best.d,
      transpose: best.t, snapped: best.snapped, tuningCents: Math.round((track.tuning ?? 0) * 100),
      beat: beatX, judged: best.s });
  });

  // ---- rhythmic tightening on the lead's beat grid: as asked, or lightly for messy takes
  for (const r of report) r.tidy = tidyReports[r.id] ?? null;
  rhythmLog.tighten = [];
  if (beatRef) {
    const grid = beatRef / leadRhythm.sub;
    for (const r of report) {
      const auto = r.tidy?.messy && settings.quantize < 0.5;
      const strength = auto ? 0.5 : settings.quantize;
      if (!strength) continue;
      const q = quantize(perTrack.get(r.id), grid, leadRhythm.phase, strength);
      perTrack.set(r.id, q.notes);
      r.quantized = q.changed;
      r.autoQuantized = auto;
      rhythmLog.tighten.push({ id: r.id, name: r.name, strength, auto, grid, ...q, notes: undefined });
    }
  }

  // ---- put the start at 0.25 s
  let all = [...perTrack.values()].flat();
  const t0 = Math.min(...all.map((n) => n.start));
  const delta = 0.25 - t0;
  for (const ns of perTrack.values()) for (const n of ns) n.start += delta;
  for (const r of report) r.shift += delta;
  const grid = beatRef ? {
    beat: beatRef, sub: leadRhythm.sub, meter: leadRhythm.meter,
    phase: (((leadRhythm.phase + delta) % beatRef) + beatRef) % beatRef,
    barStart: leadRhythm.barStart + delta,
  } : null;
  all = [...perTrack.values()].flat().sort(byStart);

  const before = arrangementStats(tracks.filter((t) => !t.muted).flatMap((t) => t.notes ?? []), palette);
  const resolved = resolveClashes(all, { palette, weights });
  if (!verifyAllowed(resolved.notes, palette)) throw new Error('internal error: guarantee violated');
  const after = arrangementStats(resolved.notes, palette);

  for (const r of report) {
    r.trimmed = resolved.removed.filter((x) => x.track === r.id && x.action === 'trimmed').length;
    r.dropped = resolved.removed.filter((x) => x.track === r.id && x.action === 'dropped').length;
    r.notesIn = tracks.find((t) => t.id === r.id).notes.length;
    r.notesOut = resolved.notes.filter((n) => n.track === r.id).length;
  }
  const finalNotes = resolved.notes.sort(byStart);
  const story = rhythmStory({ log: rhythmLog, grid, report, removed: resolved.removed, notes: finalNotes, settings });

  return {
    empty: false,
    key: { ...key, name: keyName(key) },
    detectedKey: leadKey.name,
    beat: beatRef,
    bpm: beatRef ? Math.round(60 / beatRef) : null,
    notes: finalNotes,
    grid,
    rhythm: story,
    removed: resolved.removed,
    // full extents of every note the resolver shortened or removed (for display)
    ghosts: [...new Set(resolved.removed.map((r) => r.id))].map((id) => all.find((n) => n.id === id)),
    tracks: report,
    stats: { before, after },
    settings,
  };
}
