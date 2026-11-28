// The guarantee pass.
//
// After all the creative choices, walk through the music in time order. Wherever the notes
// sounding together do not form one of the allowed chords, shorten or remove the least
// important clashing note. Because
//   * every subset of an allowed chord is allowed, and
//   * a single note on its own is always allowed,
// removing notes can never break an earlier moment, and the loop must finish. The result is
// that EVERY moment of the output is an allowed chord, and the output is made only of input
// notes (possibly shortened) — nothing is ever added.

import { allowedTable, pcMask, NOTE_NAMES } from './theory.js';
import { slices } from './score.js';
import { MIN_NOTE_S } from './notes.js';

const name = (m) => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;

export function resolveClashes(input, { palette = 'balanced', weights = {} } = {}) {
  const { table } = allowedTable(palette);
  const notes = input.map((n) => ({ ...n }));
  const removed = [];   // { id, track, at, action: 'dropped' | 'trimmed', reason }
  const importance = (n) => (weights[n.track] ?? 1) * (n.vel ?? 1) * Math.sqrt(Math.min(n.dur, 2));

  let guard = 0;
  let from = -Infinity;
  for (;;) {
    if (++guard > 100000) throw new Error('resolver did not converge'); // unreachable in theory
    const live = notes.filter((n) => !n.dropped);
    const bad = slices(live).find((s) => s.t1 > from && !table[pcMask(s.notes.map((n) => n.midi))]);
    if (!bad) break;
    from = bad.t0;
    const sounding = bad.notes;
    // prefer a note whose removal alone fixes this moment, then the least important one
    const fixes = (v) => table[pcMask(sounding.filter((n) => n !== v).map((n) => n.midi))] === 1;
    const victim = [...sounding].sort((a, b) => (fixes(b) - fixes(a)) || (importance(a) - importance(b)))[0];
    const others = sounding.filter((n) => n !== victim).map((n) => name(n.midi)).join('+');
    const kept = bad.t0 - victim.start;
    if (kept >= MIN_NOTE_S) {
      victim.dur = kept;
      victim.trimmed = true;
      removed.push({ id: victim.id, track: victim.track, at: bad.t0, action: 'trimmed',
        reason: `${name(victim.midi)} clashed with ${others}` });
    } else {
      victim.dropped = true;
      removed.push({ id: victim.id, track: victim.track, at: bad.t0, action: 'dropped',
        reason: `${name(victim.midi)} clashed with ${others}` });
    }
  }
  return { notes: notes.filter((n) => !n.dropped), removed };
}

/** Check the guarantee (used by tests and as a final assertion before rendering). */
export function verifyAllowed(notes, palette) {
  const { table } = allowedTable(palette);
  return slices(notes).every((s) => table[pcMask(s.notes.map((n) => n.midi))] === 1);
}
