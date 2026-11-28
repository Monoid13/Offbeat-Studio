// Public entry point of the engine (works in browsers, web workers and Node).

export { analyzeRecording } from './notes.js';
export { arrange, DEFAULT_SETTINGS } from './arrange.js';
export { renderArrangement, INSTRUMENTS, OUT_SR } from './render.js';
export { encodeWav, encodeMidi } from './files.js';
export { verifyAllowed } from './resolve.js';
export { ALL_KEYS, PALETTES, chordList, NOTE_NAMES } from './theory.js';
