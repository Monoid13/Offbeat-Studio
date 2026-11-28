// Heavy lifting off the UI thread: analysis, judging and rendering.
import { analyzeRecording, arrange, renderArrangement, encodeWav, encodeMidi } from '../engine/index.js';

const sources = new Map();   // trackId -> { samples, sr }
let last = null;             // last arrangement

const handlers = {
  analyze({ id, samples, sr, denoise }) {
    const a = analyzeRecording(samples, sr, id, { denoise });
    const { cleaned, ...analysis } = a;
    sources.set(id, { samples: cleaned, sr });   // the cleaned voice is what gets rendered
    const preview = cleaned.slice();
    return { analysis, cleaned: preview, transfer: [preview.buffer] };
  },
  forget({ id }) { sources.delete(id); return true; },
  arrange({ tracks, settings }) {
    last = arrange(tracks, settings);
    return last;
  },
  render({ mode, instruments, reverb }) {
    if (!last || last.empty) return null;
    const src = Object.fromEntries(sources);
    const out = renderArrangement(last, { mode, instruments, reverb, sources: src });
    return { left: out.left, right: out.right, sr: out.sr, transfer: [out.left.buffer, out.right.buffer] };
  },
  exportWav({ left, right, sr }) {
    const bytes = encodeWav([left, right], sr);
    return { bytes, transfer: [bytes.buffer] };
  },
  exportMidi({ instruments }) {
    if (!last || last.empty) return null;
    const bytes = encodeMidi(last, { instruments });
    return { bytes, transfer: [bytes.buffer] };
  },
};

self.onmessage = (e) => {
  const { id, type, payload } = e.data;
  try {
    const result = handlers[type](payload);
    const transfer = result?.transfer ?? [];
    if (result && result.transfer) delete result.transfer;
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message ?? err) });
  }
};
