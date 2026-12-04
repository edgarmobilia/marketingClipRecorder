'use strict';

// --- What the sound looks like ---
// Claude cannot hear, so it reads the soundtrack as a picture (loudness bars
// with a time grid, pauses shaded, clip boundaries marked) plus numbers
// (pauses and sounds with exact times). The same loudness envelope draws the
// waveform strip under each video clip on the timeline, so a person can also
// cut on the gap between two sentences instead of guessing.
//
// Envelope: RMS and peak of the (mono) audio every 10 ms, decoded once per
// media at 16 kHz. Program envelope: the clips' audio as the export mixes it
// (clip volume, cross-fades in transitions; speed-ups are silent).

const ENV_SR = 16000;
const ENV_STEP_MS = 10;
const ENV_FLOOR_DB = -90;
const mediaEnvelopes = new Map(); // mediaId → Promise<{ rms, peak, durationMs } | null>

const ampToDb = v => (v > 3e-5 ? 20 * Math.log10(v) : ENV_FLOOR_DB);

function mediaEnvelope(id) {
  if (!mediaEnvelopes.has(id)) mediaEnvelopes.set(id, computeEnvelope(id));
  return mediaEnvelopes.get(id);
}

async function computeEnvelope(id) {
  const blob = mediaBlobs.get(id) || (id === MAIN_MEDIA ? videoBlob : null);
  if (!blob) return null;
  let buf;
  try {
    buf = await new OfflineAudioContext(1, 1, ENV_SR).decodeAudioData(await blob.arrayBuffer());
  } catch {
    return null; // no audio track
  }
  const step = Math.round(ENV_SR * ENV_STEP_MS / 1000);
  const n = Math.ceil(buf.length / step);
  const rms = new Float32Array(n), peak = new Float32Array(n);
  const chans = [];
  for (let ch = 0; ch < buf.numberOfChannels; ch++) chans.push(buf.getChannelData(ch));
  const k = 1 / chans.length;
  for (let i = 0; i < n; i++) {
    let sum = 0, max = 0;
    const end = Math.min(buf.length, (i + 1) * step);
    for (let j = i * step; j < end; j++) {
      let v = 0;
      for (const d of chans) v += d[j];
      v *= k;
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > max) max = a;
    }
    rms[i] = Math.sqrt(sum / Math.max(1, end - i * step));
    peak[i] = max;
  }
  return { rms, peak, durationMs: buf.length / ENV_SR * 1000 };
}

// The final video's clip audio, 10 ms per value, in program time
async function programEnvelope() {
  const lay = clipLayout();
  const n = Math.ceil(programDurationMs() / ENV_STEP_MS);
  const energy = new Float32Array(n), peak = new Float32Array(n);
  const envs = new Map();
  for (const l of lay) if (!envs.has(l.clip.mediaId)) envs.set(l.clip.mediaId, await mediaEnvelope(l.clip.mediaId));
  lay.forEach((l, idx) => {
    const c = l.clip, env = envs.get(c.mediaId), next = lay[idx + 1];
    if (!env || c.speed !== 1 || c.volume === 0) return;
    for (let p = Math.ceil(l.start / ENV_STEP_MS); p < n && p * ENV_STEP_MS < l.end; p++) {
      const pMs = p * ENV_STEP_MS;
      let w = c.volume;
      if (l.tr > 0 && pMs < l.start + l.tr) w *= (pMs - l.start) / l.tr;
      if (next && next.tr > 0 && pMs >= next.start) w *= Math.max(0, 1 - (pMs - next.start) / next.tr);
      const i = Math.floor((c.in + pMs - l.start) / ENV_STEP_MS);
      if (i < 0 || i >= env.rms.length) continue;
      energy[p] += (env.rms[i] * w) ** 2;
      peak[p] = Math.max(peak[p], env.peak[i] * w);
    }
  });
  const rms = energy.map(Math.sqrt);
  return { rms, peak, durationMs: programDurationMs() };
}

// --- Pauses and sounds ---

// Silence threshold for a stretch: 10 dB over its noise floor, but never
// more than 35 dB under its loud parts (so a noisy room still has pauses)
function autoSilenceDb(dbs) {
  const s = [...dbs].filter(v => v > ENV_FLOOR_DB).sort((a, b) => a - b);
  if (!s.length) return -50;
  const floor = s[Math.floor(s.length * 0.1)], loud = s[Math.floor(s.length * 0.95)];
  return Math.round(Math.min(-25, Math.max(-60, Math.max(floor + 10, loud - 35))));
}

// [{ start, end }] in ms of the quiet stretches ≥ minMs (blips shorter than
// 40 ms — a mouse click, a key — don't break a pause)
function findPauses(dbs, startMs, thresholdDb, minMs) {
  const loud = dbs.map(v => v >= thresholdDb);
  const blip = Math.round(40 / ENV_STEP_MS);
  for (let i = 0; i < loud.length;) {
    if (!loud[i]) { i++; continue; }
    let j = i;
    while (j < loud.length && loud[j]) j++;
    if (j - i < blip) for (let k = i; k < j; k++) loud[k] = false;
    i = j;
  }
  const out = [];
  for (let i = 0; i < loud.length;) {
    if (loud[i]) { i++; continue; }
    let j = i;
    while (j < loud.length && !loud[j]) j++;
    if ((j - i) * ENV_STEP_MS >= minMs) out.push({ start: startMs + i * ENV_STEP_MS, end: startMs + j * ENV_STEP_MS });
    i = j;
  }
  return out;
}

// --- Claude's view ---

const WAVE_W = 1400, WAVE_H = 440;
const WAVE_PAD = { l: 58, r: 14, t: 34, b: 44 };
const WAVE_DB_MIN = -60;

function niceTimeStep(rangeMs, px) {
  const steps = [10, 20, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000];
  return steps.find(s => (s / rangeMs) * px >= 70) || 600000;
}

function fmtWaveTime(ms, step) {
  const dec = step < 100 ? 2 : step < 1000 ? 1 : 0;
  const s = ms / 1000;
  if (s < 60) return s.toFixed(dec) + 's';
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(dec).padStart(dec ? 3 + dec : 2, '0')}`;
}

// opts: { env, startMs, endMs, thresholdDb, pauses, marks: [{ms,label,color}], shades: [{start,end,label}], title }
function drawWavePicture(o) {
  const cv = document.createElement('canvas');
  cv.width = WAVE_W;
  cv.height = WAVE_H;
  const g = cv.getContext('2d');
  const { l, r, t, b } = WAVE_PAD;
  const pw = WAVE_W - l - r, ph = WAVE_H - t - b;
  const span = Math.max(1, o.endMs - o.startMs);
  const xOf = ms => l + ((ms - o.startMs) / span) * pw;
  const yOf = db => t + ph * (1 - (Math.max(WAVE_DB_MIN, Math.min(0, db)) - WAVE_DB_MIN) / -WAVE_DB_MIN);
  g.fillStyle = '#0f1115';
  g.fillRect(0, 0, WAVE_W, WAVE_H);
  g.font = '13px system-ui, sans-serif';
  g.textBaseline = 'middle';

  // Not on the timeline (source view)
  for (const s of o.shades || []) {
    const x0 = Math.max(l, xOf(s.start)), x1 = Math.min(l + pw, xOf(s.end));
    if (x1 <= x0) continue;
    g.fillStyle = 'rgba(120,120,120,0.22)';
    g.fillRect(x0, t, x1 - x0, ph);
    if (x1 - x0 > 40) {
      g.fillStyle = '#9aa0a6';
      g.textAlign = 'center';
      g.fillText(s.label, (x0 + x1) / 2, t + ph - 10);
    }
  }
  // Pauses
  for (const p of o.pauses) {
    const x0 = Math.max(l, xOf(p.start)), x1 = Math.min(l + pw, xOf(p.end));
    g.fillStyle = 'rgba(255,80,80,0.16)';
    g.fillRect(x0, t, x1 - x0, ph);
    g.fillStyle = 'rgba(255,110,110,0.9)';
    g.fillRect(x0, t, 1, ph);
    g.fillRect(x1 - 1, t, 1, ph);
    if (x1 - x0 > 34) {
      g.fillStyle = '#ff9b9b';
      g.textAlign = 'center';
      g.fillText(`${((p.end - p.start) / 1000).toFixed(2)}s`, (x0 + x1) / 2, t + 12);
    }
  }
  // dB grid
  g.textAlign = 'right';
  for (const db of [0, -6, -12, -20, -30, -40, -50, -60]) {
    const y = yOf(db);
    g.fillStyle = 'rgba(255,255,255,0.08)';
    g.fillRect(l, Math.round(y), pw, 1);
    g.fillStyle = '#8b93a1';
    g.fillText(`${db} dB`, l - 6, y);
  }
  // Bars: one column per pixel — RMS (body) and peak (thin tip)
  const env = o.env;
  for (let x = 0; x < pw; x++) {
    const a = o.startMs + (x / pw) * span, z = o.startMs + ((x + 1) / pw) * span;
    let rm = 0, pk = 0;
    for (let i = Math.floor(a / ENV_STEP_MS); i <= Math.floor((z - 0.001) / ENV_STEP_MS) && i < env.rms.length; i++) {
      if (i < 0) continue;
      if (env.rms[i] > rm) rm = env.rms[i];
      if (env.peak[i] > pk) pk = env.peak[i];
    }
    const yr = yOf(ampToDb(rm)), yp = yOf(ampToDb(pk));
    g.fillStyle = 'rgba(120,200,255,0.35)';
    g.fillRect(l + x, yp, 1, t + ph - yp);
    g.fillStyle = ampToDb(rm) >= o.thresholdDb ? '#4fd1a5' : '#3a6f8f';
    g.fillRect(l + x, yr, 1, t + ph - yr);
  }
  // Silence threshold
  g.strokeStyle = 'rgba(255,170,60,0.9)';
  g.setLineDash([6, 4]);
  g.beginPath();
  g.moveTo(l, yOf(o.thresholdDb) + 0.5);
  g.lineTo(l + pw, yOf(o.thresholdDb) + 0.5);
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = '#ffb550';
  g.textAlign = 'left';
  g.fillText(`pause below ${o.thresholdDb} dB`, l + 6, yOf(o.thresholdDb) - 9);
  // Clip boundaries and other marks
  for (const m of o.marks || []) {
    if (m.ms < o.startMs || m.ms > o.endMs) continue;
    const x = Math.round(xOf(m.ms));
    g.fillStyle = m.color || '#ffd34d';
    g.fillRect(x, t - 6, 2, ph + 6);
    g.textAlign = 'left';
    g.fillText(m.label, Math.min(x + 4, WAVE_W - 60), t - 12);
  }
  // Time axis
  const step = niceTimeStep(span, pw);
  g.textAlign = 'center';
  for (let ms = Math.ceil(o.startMs / step) * step; ms <= o.endMs + 0.5; ms += step) {
    const x = Math.round(xOf(ms));
    g.fillStyle = 'rgba(255,255,255,0.13)';
    g.fillRect(x, t, 1, ph);
    g.fillStyle = '#d5d9e0';
    g.fillRect(x, t + ph, 1, 6);
    g.fillText(fmtWaveTime(ms, step), x, t + ph + 18);
  }
  const minor = step / 5;
  g.fillStyle = 'rgba(255,255,255,0.35)';
  for (let ms = Math.ceil(o.startMs / minor) * minor; ms <= o.endMs; ms += minor) g.fillRect(Math.round(xOf(ms)), t + ph, 1, 3);
  g.strokeStyle = 'rgba(255,255,255,0.35)';
  g.strokeRect(l + 0.5, t + 0.5, pw - 1, ph - 1);
  // Title
  g.fillStyle = '#ffffff';
  g.textAlign = 'left';
  g.font = '600 14px system-ui, sans-serif';
  g.fillText(o.title, 8, 12);
  g.font = '12px system-ui, sans-serif';
  g.fillStyle = '#8b93a1';
  g.textAlign = 'right';
  g.fillText('green: sound · blue: under the threshold · red: pause · light: peaks', WAVE_W - r, 12);
  return cv;
}

// Everything get_waveform returns. where: { timebase, mediaId, startMs, endMs, thresholdDb, minPauseMs }
async function waveformReport(where) {
  const program = where.timebase !== 'source';
  const mediaId = program ? null : (where.mediaId || MAIN_MEDIA);
  const env = program ? await programEnvelope() : await mediaEnvelope(mediaId);
  if (!env) throw new Error(`"${mediaName(mediaId)}" has no audio track`);
  const total = program ? programDurationMs() : (mediaDurationMs(mediaId) || env.durationMs);
  const startMs = Math.max(0, Math.min(total - 100, where.startMs ?? 0));
  const endMs = Math.max(startMs + 100, Math.min(total, where.endMs ?? total));
  const i0 = Math.floor(startMs / ENV_STEP_MS), i1 = Math.min(env.rms.length, Math.ceil(endMs / ENV_STEP_MS));
  const dbs = Array.from(env.rms.subarray(i0, i1), ampToDb);
  const thresholdDb = Number.isFinite(where.thresholdDb) ? Math.round(where.thresholdDb) : autoSilenceDb(dbs);
  const pauses = findPauses(dbs, i0 * ENV_STEP_MS, thresholdDb, where.minPauseMs ?? 250)
    .map(p => ({ start: Math.max(startMs, p.start), end: Math.min(endMs, p.end) }))
    .filter(p => p.end - p.start >= 1);

  // Where things are, in the time base Claude passes to the clip tools
  const lay = clipLayout();
  const marks = [], shades = [];
  if (program) {
    for (const x of lay) marks.push({ ms: x.start, label: `${x.clip.id}${x.tr ? ' ⟷' : ''}`, color: x.tr ? '#c084fc' : '#ffd34d' });
    marks.push({ ms: programDurationMs(), label: 'end', color: '#ffd34d' });
  } else {
    const kept = lay.filter(x => x.clip.mediaId === mediaId).map(x => x.clip).sort((a, b) => a.in - b.in);
    let pos = 0;
    for (const c of kept) {
      if (c.in > pos) shades.push({ start: pos, end: c.in, label: 'not in the video' });
      marks.push({ ms: c.in, label: `${c.id} in`, color: '#ffd34d' });
      marks.push({ ms: c.out, label: `${c.id} out`, color: '#ffd34d' });
      pos = Math.max(pos, c.out);
    }
    if (pos < total) shades.push({ start: pos, end: total, label: kept.length ? 'not in the video' : 'not on the timeline' });
  }
  const r3 = v => Math.round(v) / 1000;
  const mapProgram = ms => {
    const loc = locate(ms);
    return loc ? { clip_id: loc.clip.id, source_sec: r3(loc.srcMs) } : null;
  };
  const describe = (s, e) => {
    const o = { start_sec: r3(s), end_sec: r3(e), duration_sec: r3(e - s) };
    if (program) {
      const a = mapProgram(s), z = mapProgram(Math.max(s, e - 1));
      if (a && z && a.clip_id === z.clip_id) Object.assign(o, { clip_id: a.clip_id, source_start_sec: a.source_sec, source_end_sec: r3(z.source_sec * 1000 + 1) });
    } else {
      const p = toProgramMs(mediaId, s);
      o.program_start_sec = p === null ? null : r3(p);
    }
    return o;
  };
  const sounds = [];
  let pos = startMs;
  for (const p of [...pauses, { start: endMs, end: endMs }]) {
    if (p.start - pos >= 20) {
      const a = Math.floor(pos / ENV_STEP_MS) - i0, z = Math.ceil(p.start / ENV_STEP_MS) - i0;
      const slice = dbs.slice(Math.max(0, a), Math.max(a + 1, z));
      const energy = slice.reduce((s, d) => s + Math.pow(10, d / 10), 0) / Math.max(1, slice.length);
      sounds.push({ ...describe(pos, p.start), loudness_db: Math.round(10 * Math.log10(Math.max(1e-9, energy))), peak_db: Math.round(Math.max(...slice)) });
    }
    pos = p.end;
  }
  // A compact loudness curve (≤ 300 values)
  const binMs = [50, 100, 200, 250, 500, 1000, 2000, 5000].find(b => (endMs - startMs) / b <= 300) || 10000;
  const levels = [];
  for (let s = startMs; s < endMs; s += binMs) {
    let m = 0;
    for (let i = Math.floor(s / ENV_STEP_MS); i < Math.min(env.rms.length, Math.ceil((s + binMs) / ENV_STEP_MS)); i++) m = Math.max(m, env.rms[i]);
    levels.push(Math.round(ampToDb(m)));
  }

  const label = program ? 'Final video (clip audio)' : `${mediaName(mediaId)} (source file)`;
  const cv = drawWavePicture({
    env, startMs, endMs, thresholdDb, pauses, marks, shades,
    title: `${label} · ${fmtWaveTime(startMs, 100)}–${fmtWaveTime(endMs, 100)}`,
  });
  const sfx = program ? audioClips.filter(a => a.start < endMs && a.start + audioClipLen(a) > startMs).map(a => ({
    id: a.id, name: mediaName(a.mediaId), start_sec: r3(a.start), end_sec: r3(a.start + audioClipLen(a)),
  })) : [];
  return {
    image: cv.toDataURL('image/png').split(',')[1],
    mime: 'image/png',
    timebase: program ? 'program' : 'source',
    ...(program ? {} : { media_id: mediaId }),
    start_sec: r3(startMs), end_sec: r3(endMs),
    silence_threshold_db: thresholdDb,
    pauses: pauses.map(p => describe(p.start, p.end)),
    sounds,
    levels_db: { bin_sec: binMs / 1000, values: levels },
    ...(sfx.length && { music_and_sounds_not_drawn: sfx }),
  };
}

// --- Timeline strip under each video clip (for people) ---

const clipWaveCache = new Map(); // mediaId → normalised Float32Array of RMS, or 'pending'

function clipWavePeaks(mediaId) {
  const cached = clipWaveCache.get(mediaId);
  if (cached) return cached === 'pending' ? null : cached;
  clipWaveCache.set(mediaId, 'pending');
  mediaEnvelope(mediaId).then(env => {
    if (!env) { clipWaveCache.set(mediaId, new Float32Array(0)); return; }
    let max = 0;
    for (const v of env.peak) if (v > max) max = v;
    clipWaveCache.set(mediaId, max > 0 ? env.peak.map(v => v / max) : env.peak);
    renderTimeline();
  });
  return null;
}

// Draws the clip's sound (in → out, at its speed) into a canvas
function drawClipWave(canvas, c, widthPx, heightPx) {
  const peaks = clipWavePeaks(c.mediaId);
  const w = Math.max(1, Math.min(4000, Math.round(widthPx)));
  canvas.width = w;
  canvas.height = heightPx;
  canvas.style.width = widthPx + 'px';
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, heightPx);
  if (!peaks || !peaks.length) return;
  const muted = c.speed !== 1 || c.volume === 0;
  g.fillStyle = muted ? 'rgba(255,255,255,0.25)' : 'rgba(170, 255, 215, 0.85)';
  const srcLen = c.out - c.in;
  for (let x = 0; x < w; x++) {
    const a = c.in + (x / w) * srcLen, z = c.in + ((x + 1) / w) * srcLen;
    let p = 0;
    for (let i = Math.floor(a / ENV_STEP_MS); i <= Math.floor(z / ENV_STEP_MS) && i < peaks.length; i++) if (peaks[i] > p) p = peaks[i];
    // Square root lifts quiet speech so pauses stand out against it
    const h = Math.max(1, Math.sqrt(Math.min(1, p * (muted ? 1 : c.volume))) * heightPx);
    g.fillRect(x, heightPx - h, 1, h);
  }
}
