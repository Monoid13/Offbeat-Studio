// Turns the rhythm decisions into a step-by-step explanation with the actual numbers.

const ms = (s) => `${Math.round(s * 1000)} ms`;
const sec = (s) => `${s.toFixed(2)} s`;
const bpm = (b) => `${Math.round(b)} BPM`;
const pct = (x) => `${Math.round(x * 100)}%`;
const speed = (d) => (Math.abs(d - 1) < 0.005 ? 'unchanged speed' : `×${(1 / d).toFixed(2)} speed (${d > 1 ? 'slower' : 'faster'})`);
const signed = (s) => `${s >= 0 ? '+' : '−'}${Math.abs(s).toFixed(2)} s`;

export function rhythmStory({ log, grid, report, removed, notes, settings }) {
  const steps = [];
  const L = log.lead;

  // 1. onsets
  steps.push({
    title: 'Find where the notes start',
    text: `The rhythm is built around the lead take, “${L.name}”. Each note start (onset) in it is a time stamp to measure from. `
      + `I found ${L.onsets} note start${L.onsets === 1 ? '' : 's'}; the first one is at ${sec(L.firstOnset)}.`,
  });

  // 2. beat
  if (!L.beat) {
    steps.push({
      title: 'Measure the beat',
      text: 'There were too few notes to measure a steady pulse, so no beat grid was built and note timing was left exactly as sung.',
    });
    return { steps, summary: 'No steady beat: timing kept as recorded.' };
  }
  const others = L.candidates.slice(1).map((c) => `${c.bpm} BPM (${pct(c.strength)} as strong)`);
  steps.push({
    title: 'Measure the beat',
    text: L.method === 'autocorrelation'
      ? `I compared every note start with every later one and counted which time gaps keep repeating (autocorrelation). `
        + `The gap that repeats most is ${ms(L.beat)}, which is a tempo of ${bpm(L.bpm)}.`
      : `The note starts were too irregular for a clear repeating gap, so I used the typical gap between neighbouring notes, ${ms(L.beat)} (${bpm(L.bpm)}).`,
    details: others.length ? [`Other tempos considered: ${others.join(', ')}. They repeat less strongly; they are slower or faster readings of the same pulse (for example half or double).`] : [],
  });

  // 3. phase
  steps.push({
    title: 'Line up the beat grid',
    text: `Knowing the beat length isn't enough: the grid also has to line up with the music. Treating every note start as a position around a ${ms(L.beat)} circle and averaging them puts the beat lines at ${ms(L.phase)} into each beat. `
      + `The lead's notes land within about ±${Math.round(L.spreadMs)} ms of those lines (steadiness ${pct(L.steadiness)}, where 100% would be a metronome).`,
  });

  // 4. subdivision
  const e2 = L.subErr[2], e3 = L.subErr[3];
  steps.push({
    title: L.sub === 3 ? 'Choose the feel: triplets' : 'Choose the feel: straight',
    text: `Between beats, notes can fall on halves (straight, like most pop) or thirds (triplets, a swung or waltz-like feel). `
      + `On average the notes sit ${Math.round(e2.ms)} ms from a straight grid and ${Math.round(e3.ms)} ms from a triplet grid. `
      + `Compared with random timing that is ${pct(e2.ratio)} vs ${pct(e3.ratio)}, so the ${L.sub === 3 ? 'triplet' : 'straight'} grid fits better. `
      + `Grid step: ${ms(L.beat / L.sub)}.`,
  });

  // 5. meter
  const songEnd = notes.length ? Math.max(...notes.map((n) => n.start + n.dur)) : 0;
  const bars = notes.length ? Math.max(1, Math.ceil((songEnd - grid.barStart) / (grid.beat * grid.meter) - 0.05)) : 0;
  steps.push({
    title: `Find the bar: ${L.meter}/4`,
    text: `Strong notes (loud or long) tend to fall on the first beat of each bar. Grouping the beats in 3s and in 4s, the strongest repeating accent comes every ${L.meter} beats `
      + `(accent score ${L.meterScores[L.meter].toFixed(2)} vs ${L.meterScores[L.meter === 4 ? 3 : 4].toFixed(2)} for ${L.meter === 4 ? 3 : 4}/4). `
      + `Bar 1 starts at ${sec(grid.barStart)}${L.pickup ? ` (the first ${L.pickup} note${L.pickup === 1 ? ' is a pickup' : 's are a pickup'} before it)` : ', with the first note'}, so the song is about ${bars} bar${bars === 1 ? '' : 's'} of ${L.meter}/4 at ${bpm(L.bpm)}.`,
  });

  // 6. each other take
  for (const t of log.takes) {
    const r = report.find((x) => x.id === t.id);
    const own = t.rhythm.beat ? `its own pulse is about ${bpm(t.rhythm.bpm)}` : 'its own pulse could not be measured';
    const details = [];
    if (t.locked) {
      details.push('“Keep as is” was ticked, so its speed and start were not changed.');
    } else {
      details.push(`Speeds tried: ${t.tempos.map((x) => `${speed(x.dilate)} → score ${x.score.toFixed(2)}`).join('; ')}.`);
      details.push(`Start positions tried at the chosen speed, found by sliding its note starts along the music so far and noting where most line up: `
        + `${t.offsets.map((o) => `${signed(o.shift)} → ${o.score.toFixed(2)}`).join('; ')}.`);
    }
    const b = t.together.before, a = t.together.after;
    details.push(`Note starts landing within 50 ms of the music already placed: ${b.hit} of ${b.of} as recorded → ${a.hit} of ${a.of} after fitting.`);
    const rel = r.shift - report[0].shift;
    steps.push({
      title: `Fit “${t.name}” to the beat`,
      text: `Taken alone, ${own}; the lead is ${bpm(L.bpm)}. The score for each option combines how well the notes harmonise, how many start together, and a small penalty for bigger changes. `
        + `Chosen: ${speed(t.chosen.dilate)}, ${Math.abs(rel) < 0.02 ? 'starting together with the lead' : `moved ${Math.abs(rel).toFixed(2)} s ${rel > 0 ? 'later' : 'earlier'}`}.`,
      details,
    });
  }

  // 7. tightening
  const tl = log.tighten ?? [];
  if (!tl.length) {
    steps.push({ title: 'Tighten to the grid: off', text: 'Rhythm tightening was switched off, so notes keep the exact timing they were sung with (after the speed and start changes above).' });
  } else {
    steps.push({
      title: 'Tighten to the grid',
      text: `Each note start is pulled part of the way toward its nearest grid line (every ${ms(grid.beat / grid.sub)}). It is pulled only part of the way so the timing still feels human. `
        + 'A note is never moved past its neighbour, so the order of the music never changes.',
      details: tl.map((q) => `${q.name}: pulled ${pct(q.strength)} of the way${q.auto ? ' (more than usual, because this take was messy)' : ''}. `
        + `${q.changed} note${q.changed === 1 ? '' : 's'} moved, on average ${Math.round(q.meanMs)} ms (largest ${Math.round(q.maxMs)} ms). `
        + `Average distance from the grid: ${Math.round(q.beforeMs)} ms → ${Math.round(q.afterMs)} ms.`
        + (q.kept ? ` ${q.kept} note${q.kept === 1 ? ' was' : 's were'} left where ${q.kept === 1 ? 'it was' : 'they were'}, because moving would have pushed into the previous note.` : '')),
    });
  }

  // 8. phrasing
  const phr = [];
  for (const r of report) {
    const bits = [];
    if (r.tidy?.legato) bits.push(`${r.tidy.legato} short silence${r.tidy.legato === 1 ? '' : 's'} filled by holding the previous note longer`);
    const trims = removed.filter((x) => x.track === r.id && x.action === 'trimmed').length;
    const drops = removed.filter((x) => x.track === r.id && x.action === 'dropped').length;
    if (trims) bits.push(`${trims} note ending${trims === 1 ? '' : 's'} shortened where ${trims === 1 ? 'it' : 'they'} would clash with another part`);
    if (drops) bits.push(`${drops} note${drops === 1 ? '' : 's'} left out because ${drops === 1 ? 'it' : 'they'} would clash with another part even when shortened`);
    if (bits.length) phr.push(`${r.name}: ${bits.join('; ')}.`);
  }
  steps.push({
    title: 'Shape the phrases',
    text: phr.length
      ? 'Last, note lengths were adjusted. This changes where notes end, never where they start.'
      : 'No note lengths needed changing: every note keeps the length it was sung with.',
    details: phr,
  });

  // 9. result
  const g = grid.beat / grid.sub;
  const onGrid = notes.filter((n) => { const x = (n.start - grid.phase) / g; return Math.abs(x - Math.round(x)) * g <= 0.03; }).length;
  steps.push({
    title: 'Result',
    text: `${bars} bar${bars === 1 ? '' : 's'} of ${grid.meter}/4 at ${bpm(60 / grid.beat)}, ${L.sub === 3 ? 'triplet' : 'straight'} feel. `
      + `${onGrid} of ${notes.length} note starts are within 30 ms of the grid.`,
  });

  return {
    steps,
    summary: `${bpm(60 / grid.beat)}, ${grid.meter}/4, ${L.sub === 3 ? 'triplet' : 'straight'} feel, ${bars} bars`,
  };
}
