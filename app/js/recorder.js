// Microphone recording that works across Chrome, Edge, Firefox, Safari (incl. iOS) and the
// desktop app.
//
// Two recorders run at once and the first good one wins:
//   1. raw PCM straight from the Web Audio graph (no encoding, no decoding)
//   2. MediaRecorder (compressed), decoded afterwards
// so a browser quirk in either path never loses a take. Every failure becomes a
// RecorderError with a message that says what to do.

export class RecorderError extends Error {}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const isWin = /Win/.test(navigator.platform || navigator.userAgent);

function deniedHelp() {
  if (window.consonanceDesktop) {
    if (isMac) return 'Microphone access is turned off for Consonance. Open System Settings → Privacy & Security → Microphone, switch Consonance on, then restart the app.';
    if (isWin) return 'Microphone access is blocked. Open Windows Settings → Privacy & security → Microphone and turn on "Let desktop apps access your microphone".';
    return 'Microphone access was blocked by the system. Check your sound settings and that no other app is holding the microphone.';
  }
  return 'Microphone access was blocked. Click the microphone or lock icon in the address bar, allow the microphone for this site, then try again.';
}

function friendly(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return new RecorderError(deniedHelp());
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new RecorderError('No microphone was found. Plug one in (or check it is enabled), then try again.');
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return new RecorderError('The microphone could not be started. Another app may be using it: close it and try again.');
    default:
      return new RecorderError(`The microphone could not be opened (${err?.name || 'error'}: ${err?.message || err}).`);
  }
}

/** decodeAudioData with the old callback form as a fallback (older Safari). */
export function decodeAudio(ac, arrayBuffer) {
  return new Promise((resolve, reject) => {
    const p = ac.decodeAudioData(arrayBuffer, resolve, reject);
    if (p && typeof p.then === 'function') p.then(resolve, reject);
  });
}

export function toMono(buf) {
  const n = buf.length, ch = buf.numberOfChannels;
  const mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
  }
  return mono;
}

function peakOf(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; }
  return p;
}

async function openStream() {
  if (!window.isSecureContext) {
    throw new RecorderError('Recording needs a secure page. Open the app from http://localhost or an https:// address, not by double-clicking index.html.');
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new RecorderError("This browser can't record audio. Use a current Chrome, Edge, Firefox or Safari, or upload a recording instead.");
  }
  if (window.consonanceDesktop?.requestMicrophone) {
    const ok = await window.consonanceDesktop.requestMicrophone();
    if (!ok) throw new RecorderError(deniedHelp());
  }
  const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: raw });
  } catch (err) {
    // some devices reject the processing constraints: fall back to plain audio
    if (err?.name === 'OverconstrainedError' || err?.name === 'ConstraintNotSatisfiedError' || err?.name === 'TypeError') {
      try { return await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { throw friendly(e); }
    }
    throw friendly(err);
  }
}

/**
 * Start recording. `ac` must be an AudioContext created/resumed inside the click handler.
 * Returns { stop(): Promise<{samples, sr}>, cancel() }.
 */
export async function startRecording(ac, { onLevel } = {}) {
  const stream = await openStream();
  if (ac.state !== 'running') { try { await ac.resume(); } catch { /* handled below */ } }

  // ---- path 1: raw PCM
  const pcm = [];
  let pcmLen = 0;
  let nodes = null;
  try {
    const src = ac.createMediaStreamSource(stream);
    const proc = ac.createScriptProcessor(4096, 1, 1);
    const mute = ac.createGain();
    mute.gain.value = 0; // keeps the processor running without playing the mic back
    proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      pcm.push(new Float32Array(d));
      pcmLen += d.length;
      onLevel?.(peakOf(d));
    };
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ac.destination);
    nodes = { src, proc, mute };
  } catch (err) {
    console.warn('raw capture unavailable, using MediaRecorder only:', err);
  }

  // ---- path 2: MediaRecorder
  let mr = null;
  const blobs = [];
  if (typeof MediaRecorder !== 'undefined') {
    try {
      mr = new MediaRecorder(stream);
      mr.ondataavailable = (e) => { if (e.data && e.data.size) blobs.push(e.data); };
      mr.start(500);
    } catch (err) {
      console.warn('MediaRecorder unavailable:', err);
      mr = null;
    }
  }
  if (!nodes && !mr) {
    stream.getTracks().forEach((t) => t.stop());
    throw new RecorderError("This browser can't capture audio from the microphone. Try another browser, or upload a recording instead.");
  }

  // level meter fallback when the raw path is unavailable
  let meterTimer = 0;
  if (!nodes && onLevel) {
    try {
      const an = ac.createAnalyser();
      ac.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      meterTimer = setInterval(() => { an.getFloatTimeDomainData(buf); onLevel(peakOf(buf)); }, 60);
    } catch { /* no meter, recording still works */ }
  }

  const cleanup = () => {
    clearInterval(meterTimer);
    if (nodes) {
      nodes.proc.onaudioprocess = null;
      try { nodes.src.disconnect(); nodes.proc.disconnect(); nodes.mute.disconnect(); } catch { /* already gone */ }
    }
    stream.getTracks().forEach((t) => t.stop());
  };

  return {
    async stop() {
      if (mr && mr.state !== 'inactive') {
        await new Promise((resolve) => {
          mr.onstop = resolve;
          mr.onerror = resolve;
          try { mr.stop(); } catch { resolve(); }
          setTimeout(resolve, 3000); // never hang on a misbehaving recorder
        });
      }
      cleanup();
      // prefer the raw capture when it has real sound in it
      if (pcmLen > 0.3 * ac.sampleRate) {
        const samples = new Float32Array(pcmLen);
        let o = 0;
        for (const c of pcm) { samples.set(c, o); o += c.length; }
        if (peakOf(samples) > 1e-4) return { samples, sr: ac.sampleRate };
      }
      if (blobs.length) {
        try {
          const blob = new Blob(blobs, { type: mr?.mimeType || blobs[0].type });
          const buf = await decodeAudio(ac, await blob.arrayBuffer());
          const samples = toMono(buf);
          if (samples.length > 0.3 * buf.sampleRate && peakOf(samples) > 1e-4) return { samples, sr: buf.sampleRate };
        } catch (err) {
          console.warn('could not decode MediaRecorder output:', err);
        }
      }
      if (pcmLen > 0 || blobs.length) {
        throw new RecorderError('The recording is silent. Check the microphone is not muted and is the one selected in your system sound settings.');
      }
      throw new RecorderError('Nothing was recorded. Please try again, and record for at least a second.');
    },
    cancel() {
      try { if (mr && mr.state !== 'inactive') mr.stop(); } catch { /* ignore */ }
      cleanup();
    },
  };
}
