'use strict';

// --- Sound recipes: synthesised sound effects ---
// A sound is JSON rendered offline with Web Audio into a WAV that goes to the
// media bin like any imported sound. Values may be a number, an expression
// (vars t = seconds into the voice, u = 0→1 over the voice, d = its length)
// or automation points [[seconds, value], …] (straight ramps between them).
//
// recipe: {
//   label, desc, duration (s, ≤ 30), gain (master), normalize (default true: peak at −1 dBFS),
//   voices: [{
//     type: sine | square | sawtooth | triangle | noise, color: white | pink | brown (noise),
//     start, end (s; default the whole sound), freq (Hz), detune (cents), gain, pan (−1…1),
//     filter: { type: lowpass | highpass | bandpass | notch | peaking, freq, q, gain }
//   }],
//   reverb: { seconds, mix (0–1) }
// }

const SYNTH_SR = 48000;
const OSC_TYPES = ['sine', 'square', 'sawtooth', 'triangle'];
const FILTER_TYPES = ['lowpass', 'highpass', 'bandpass', 'notch', 'peaking', 'lowshelf', 'highshelf'];

const BUILTIN_SOUNDS = {
  whoosh: { label: 'Whoosh', desc: 'Air swish for a transition or a fast move', duration: 0.7,
    voices: [{ type: 'noise', color: 'pink', gain: [[0, 0], [0.3, 1], [0.7, 0]], pan: '-0.7 + 1.4*u',
      filter: { type: 'bandpass', freq: [[0, 300], [0.32, 2600], [0.7, 450]], q: 1.4 } }] },
  riser: { label: 'Riser', desc: 'Tension that builds up before a reveal', duration: 2,
    voices: [
      { type: 'noise', color: 'white', gain: 'pow(u, 2)*0.6', filter: { type: 'bandpass', freq: '300*pow(20, u)', q: 2 } },
      { type: 'sawtooth', freq: '110*pow(4, u)', gain: 'pow(u, 3)*0.25', filter: { type: 'lowpass', freq: '600 + 4000*u', q: 1 } },
    ], reverb: { seconds: 1.5, mix: 0.25 } },
  click: { label: 'Click', desc: 'Short UI click', duration: 0.06,
    voices: [
      { type: 'sine', freq: 2100, gain: 'exp(-t*180)' },
      { type: 'noise', gain: 'exp(-t*300)*0.5', filter: { type: 'highpass', freq: 3500 } },
    ] },
  pop: { label: 'Pop', desc: 'Bubbly pop for something appearing', duration: 0.14,
    voices: [{ type: 'sine', freq: [[0, 950], [0.07, 190]], gain: [[0, 0], [0.004, 1], [0.13, 0]] }] },
  ding: { label: 'Ding', desc: 'Bright bell for a highlight', duration: 1.4,
    voices: [
      { type: 'sine', freq: 1318.5, gain: 'exp(-t*4)' },
      { type: 'sine', freq: 2637, gain: 'exp(-t*7)*0.35' },
      { type: 'sine', freq: 3956, gain: 'exp(-t*11)*0.12' },
    ], reverb: { seconds: 1.2, mix: 0.2 } },
  success: { label: 'Success', desc: 'Two-note "done" chime', duration: 1.2,
    voices: [
      { type: 'triangle', freq: 880, start: 0, gain: 'exp(-t*5)' },
      { type: 'triangle', freq: 1318.5, start: 0.11, gain: 'exp(-t*4)' },
    ], reverb: { seconds: 1, mix: 0.2 } },
  impact: { label: 'Impact', desc: 'Deep hit for a big moment or a title', duration: 1.2,
    voices: [
      { type: 'sine', freq: [[0, 140], [0.5, 38]], gain: 'exp(-t*4)' },
      { type: 'noise', color: 'brown', gain: 'exp(-t*14)*0.8', filter: { type: 'lowpass', freq: 500 } },
    ], reverb: { seconds: 1.6, mix: 0.2 } },
  typing: { label: 'Typing', desc: 'Keyboard ticks (place under typing)', duration: 1.5,
    voices: [{ type: 'noise', gain: 'step(0.35, rand(floor(t*13)))*exp(-((t*13) % 1)*30)',
      filter: { type: 'bandpass', freq: '2200 + 900*rand(floor(t*13)+3)', q: 3 } }] },
  notify: { label: 'Notification', desc: 'Soft two-tone ping', duration: 0.8,
    voices: [
      { type: 'sine', freq: 1046.5, start: 0, end: 0.4, gain: 'exp(-t*9)' },
      { type: 'sine', freq: 1568, start: 0.09, gain: 'exp(-t*7)' },
    ], reverb: { seconds: 0.8, mix: 0.15 } },
};

function soundRegistry() {
  return { ...BUILTIN_SOUNDS, ...fxLibrary.sounds };
}

function validateValue(v, path) {
  if (Array.isArray(v)) {
    if (!v.length || v.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) {
      throw new Error(`${path}: automation must be [[seconds, value], …]`);
    }
  } else if (typeof v === 'string') {
    try { fxCompile(v); } catch (err) { throw new Error(`${path}: ${err.message}`); }
  } else if (v !== undefined && !Number.isFinite(v)) {
    throw new Error(`${path}: must be a number, an expression or [[seconds, value], …]`);
  }
}

function validateSoundRecipe(r) {
  if (!r || typeof r !== 'object') throw new Error('The sound must be an object');
  const d = Number(r.duration);
  if (!(d >= 0.02 && d <= 30)) throw new Error('duration must be 0.02–30 s');
  if (!Array.isArray(r.voices) || !r.voices.length || r.voices.length > 16) throw new Error('voices: 1–16 voices');
  r.voices.forEach((v, i) => {
    const p = `voices[${i}]`;
    if (v.type !== 'noise' && !OSC_TYPES.includes(v.type)) throw new Error(`${p}.type — ${[...OSC_TYPES, 'noise'].join(', ')}`);
    for (const k of ['freq', 'detune', 'gain', 'pan']) validateValue(v[k], `${p}.${k}`);
    if (v.filter) {
      if (!FILTER_TYPES.includes(v.filter.type)) throw new Error(`${p}.filter.type — ${FILTER_TYPES.join(', ')}`);
      for (const k of ['freq', 'q', 'gain']) validateValue(v.filter[k], `${p}.filter.${k}`);
    }
  });
}

// Sets an AudioParam from a recipe value over [t0, t1] (seconds)
function automate(param, v, t0, t1, def, lo = -Infinity, hi = Infinity) {
  const clampV = x => Math.min(hi, Math.max(lo, x));
  if (v === undefined || v === null) { param.setValueAtTime(clampV(def), t0); return; }
  if (typeof v === 'number') { param.setValueAtTime(clampV(v), t0); return; }
  if (Array.isArray(v)) {
    const pts = [...v].sort((a, b) => a[0] - b[0]);
    param.setValueAtTime(clampV(pts[0][1]), t0);
    for (const [t, val] of pts) param.linearRampToValueAtTime(clampV(val), t0 + Math.max(0, t));
    return;
  }
  const f = fxCompile(v);
  const d = Math.max(0.001, t1 - t0);
  const n = Math.max(2, Math.min(8000, Math.ceil(d * 400)));
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    curve[i] = clampV(f({ t: u * d, u, d }));
  }
  param.setValueCurveAtTime(curve, t0, d);
}

function noiseBuffer(ac, seconds, color = 'white') {
  const len = Math.max(1, Math.ceil(seconds * ac.sampleRate));
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    if (color === 'pink') {
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    } else if (color === 'brown') {
      last = (last + 0.02 * w) / 1.02;
      d[i] = last * 3.5;
    } else d[i] = w;
  }
  return buf;
}

function impulseResponse(ac, seconds) {
  const len = Math.max(1, Math.ceil(seconds * ac.sampleRate));
  const buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
  }
  return buf;
}

async function renderSoundRecipe(r) {
  validateSoundRecipe(r);
  const dur = Number(r.duration);
  const tail = r.reverb ? Math.min(4, Number(r.reverb.seconds) || 1) : 0;
  const total = dur + tail;
  const ac = new OfflineAudioContext(2, Math.ceil(total * SYNTH_SR), SYNTH_SR);
  const master = ac.createGain();
  master.gain.value = Number.isFinite(r.gain) ? r.gain : 1;
  const dry = ac.createGain();
  master.connect(dry);
  dry.connect(ac.destination);
  if (r.reverb) {
    const mix = Math.min(1, Math.max(0, Number(r.reverb.mix) || 0.2));
    const conv = ac.createConvolver();
    conv.buffer = impulseResponse(ac, Math.max(0.1, tail));
    const wet = ac.createGain();
    wet.gain.value = mix;
    dry.gain.value = 1 - mix * 0.5;
    master.connect(conv);
    conv.connect(wet);
    wet.connect(ac.destination);
  }
  for (const v of r.voices) {
    const t0 = Math.max(0, Number(v.start) || 0);
    const t1 = Math.min(dur, Number.isFinite(v.end) ? v.end : dur);
    if (t1 <= t0) continue;
    let src;
    if (v.type === 'noise') {
      src = ac.createBufferSource();
      src.buffer = noiseBuffer(ac, t1 - t0, v.color);
    } else {
      src = ac.createOscillator();
      src.type = v.type;
      automate(src.frequency, v.freq, t0, t1, 440, 1, 20000);
      automate(src.detune, v.detune, t0, t1, 0, -4800, 4800);
    }
    let node = src;
    if (v.filter) {
      const f = ac.createBiquadFilter();
      f.type = v.filter.type;
      automate(f.frequency, v.filter.freq, t0, t1, 1000, 10, 20000);
      automate(f.Q, v.filter.q, t0, t1, 1, 0.0001, 100);
      automate(f.gain, v.filter.gain, t0, t1, 0, -40, 40);
      node.connect(f);
      node = f;
    }
    const g = ac.createGain();
    automate(g.gain, v.gain, t0, t1, 1, 0, 4);
    // 3 ms ramps at both ends: no clicks however the voice is cut
    const edge = ac.createGain();
    edge.gain.setValueAtTime(0, t0);
    edge.gain.linearRampToValueAtTime(1, t0 + 0.003);
    edge.gain.setValueAtTime(1, Math.max(t0 + 0.003, t1 - 0.003));
    edge.gain.linearRampToValueAtTime(0, t1);
    node.connect(g);
    g.connect(edge);
    let out = edge;
    if (v.pan !== undefined) {
      const p = ac.createStereoPanner();
      automate(p.pan, v.pan, t0, t1, 0, -1, 1);
      edge.connect(p);
      out = p;
    }
    out.connect(master);
    src.start(t0);
    src.stop(t1);
  }
  const buf = await ac.startRendering();
  // Trim the silent reverb tail and normalise
  let peak = 0, last = 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < d.length; i++) {
      const a = Math.abs(d[i]);
      if (a > peak) peak = a;
      if (a > 0.001) last = Math.max(last, i);
    }
  }
  if (peak === 0) throw new Error('The sound is silent — check gains, start/end and frequencies');
  const k = r.normalize === false ? Math.min(1, 0.98 / peak) : 0.89 / peak;
  const len = Math.max(Math.ceil(dur * SYNTH_SR), Math.min(buf.length, last + Math.round(0.02 * SYNTH_SR)));
  const out = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: SYNTH_SR });
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch).subarray(0, len);
    const o = new Float32Array(len);
    for (let i = 0; i < len; i++) o[i] = d[i] * k;
    out.copyToChannel(o, ch);
  }
  return out;
}

function audioBufferToWav(buf) {
  const ch = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
  const data = new DataView(new ArrayBuffer(44 + len * ch * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); data.setUint32(4, 36 + len * ch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
  data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true); data.setUint16(34, 16, true);
  str(36, 'data'); data.setUint32(40, len * ch * 2, true);
  const chans = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      data.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([data.buffer], { type: 'audio/wav' });
}

// --- Picture of a sound (so Claude can check what it made) ---

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci;
        const vi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// Waveform on top, log-frequency spectrogram (50 Hz–16 kHz) below; JPEG base64
function soundPicture(buf, width = 600) {
  const N = 1024, rows = 160, waveH = 70;
  const d = buf.getChannelData(0);
  const cols = Math.max(20, Math.min(width, Math.floor(d.length / 64)));
  const cv = document.createElement('canvas');
  cv.width = cols; cv.height = waveH + rows + 16;
  const g = cv.getContext('2d');
  g.fillStyle = '#0c0c10'; g.fillRect(0, 0, cv.width, cv.height);
  // Waveform
  g.fillStyle = '#5eead4';
  const per = d.length / cols;
  for (let x = 0; x < cols; x++) {
    let mx = 0;
    for (let i = Math.floor(x * per); i < Math.min(d.length, Math.floor((x + 1) * per)); i++) mx = Math.max(mx, Math.abs(d[i]));
    const h = Math.max(1, mx * (waveH - 6));
    g.fillRect(x, waveH / 2 - h / 2, 1, h);
  }
  // Spectrogram
  const img = g.createImageData(cols, rows);
  const re = new Float64Array(N), im = new Float64Array(N);
  const sr = buf.sampleRate;
  const fLo = 50, fHi = Math.min(16000, sr / 2);
  for (let x = 0; x < cols; x++) {
    const c = Math.floor((x + 0.5) * per);
    for (let i = 0; i < N; i++) {
      const s = d[c - N / 2 + i] || 0;
      re[i] = s * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
      im[i] = 0;
    }
    fftInPlace(re, im);
    for (let y = 0; y < rows; y++) {
      const f = fLo * Math.pow(fHi / fLo, 1 - y / (rows - 1));
      const bin = Math.min(N / 2 - 1, Math.round(f / sr * N));
      const mag = Math.hypot(re[bin], im[bin]);
      const db = 20 * Math.log10(mag + 1e-9);
      const v = Math.min(1, Math.max(0, (db + 60) / 70));
      const o = (y * cols + x) * 4;
      img.data[o] = Math.round(255 * Math.min(1, v * 1.6));
      img.data[o + 1] = Math.round(255 * Math.max(0, v * 1.4 - 0.4));
      img.data[o + 2] = Math.round(255 * Math.max(0, 0.6 - v) * (v > 0.05 ? 1 : 0.3));
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, waveH);
  g.fillStyle = '#aaa';
  g.font = '11px system-ui, sans-serif';
  g.fillText(`0 – ${(buf.length / sr).toFixed(2)} s · 50 Hz – ${Math.round(fHi / 1000)} kHz (log)`, 4, cv.height - 4);
  return cv.toDataURL('image/jpeg', 0.85).split(',')[1];
}

function soundStats(buf) {
  let peak = 0, sum = 0, n = 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    for (const s of buf.getChannelData(ch)) { const a = Math.abs(s); if (a > peak) peak = a; sum += s * s; n++; }
  }
  const db = x => Math.round(20 * Math.log10(x + 1e-9) * 10) / 10;
  return { duration_sec: Math.round(buf.length / buf.sampleRate * 1000) / 1000, peak_db: db(peak), rms_db: db(Math.sqrt(sum / n)) };
}

// Renders a recipe (or a preset by name) into a WAV in the media bin
async function createSound({ preset, name, recipe, scaleDuration }) {
  let r = recipe;
  let key = fxSlug(name || preset);
  if (!r) {
    r = soundRegistry()[preset];
    if (!r) throw new Error(`Unknown sound "${preset}"; use ${Object.keys(soundRegistry()).join(', ')} or pass a recipe`);
    if (scaleDuration && scaleDuration !== 1) r = scaleRecipe(r, scaleDuration);
  } else {
    if (!key) throw new Error('Give the sound a name');
    if (BUILTIN_SOUNDS[key]) throw new Error(`"${key}" is a built-in sound; choose another name`);
    validateSoundRecipe(r);
    r = { ...r, label: r.label || name, by: r.by || 'claude' };
    fxLibrary.sounds[key] = r;
    saveFxLibrary();
  }
  const buf = await renderSoundRecipe(r);
  const m = await importMedia(audioBufferToWav(buf), `${r.label || key}.wav`);
  m.recipe = key;
  return { media: m, buffer: buf, key };
}

// A preset made longer / shorter: times and point positions stretch
function scaleRecipe(r, k) {
  const scalePts = v => (Array.isArray(v) ? v.map(([t, x]) => [t * k, x]) : v);
  return {
    ...r, duration: r.duration * k,
    voices: r.voices.map(v => ({
      ...v,
      start: v.start !== undefined ? v.start * k : undefined,
      end: v.end !== undefined ? v.end * k : undefined,
      freq: scalePts(v.freq), gain: scalePts(v.gain), pan: scalePts(v.pan),
      filter: v.filter && { ...v.filter, freq: scalePts(v.filter.freq) },
    })),
  };
}
