'use strict';

// --- Audio track: music, voice-over and sound effects ---
// Sounds sit on the timeline in PROGRAM time (the final video), independent
// of the video clips: a music bed stays put when clips are trimmed or
// reordered. Overlapping sounds stack on lanes and are mixed together.
//
// audioClip: { id, mediaId, start, in, out, volume, fadeIn, fadeOut }
//   start: program ms where it begins; in/out: ms of the sound file;
//   volume 0–2; fadeIn / fadeOut: ms

let audioClips = [];
let nextAudioClipId = 1;
let selectedAudioClipId = null;

const MIN_AUDIO_MS = 50;

function audioClipLen(a) {
  return a.out - a.in;
}

function audioClipById(id) {
  return audioClips.find(a => a.id === id) || null;
}

function normalizeAudioClip(a) {
  const dur = mediaDurationMs(a.mediaId) || Infinity;
  const num = (v, def) => (Number.isFinite(Number(v)) ? Number(v) : def);
  a.start = Math.max(0, Math.round(num(a.start, 0)));
  a.in = Math.max(0, Math.round(num(a.in, 0)));
  a.out = Math.round(Math.min(dur, num(a.out, dur)));
  if (a.out - a.in < MIN_AUDIO_MS) {
    a.in = Math.max(0, Math.min(a.in, dur - MIN_AUDIO_MS));
    a.out = Math.min(dur, a.in + MIN_AUDIO_MS);
  }
  a.volume = Math.round(Math.min(VOLUME_MAX, Math.max(0, num(a.volume, 1))) * 100) / 100;
  const half = audioClipLen(a) / 2;
  a.fadeIn = Math.round(Math.min(half, Math.max(0, num(a.fadeIn, 0))));
  a.fadeOut = Math.round(Math.min(half, Math.max(0, num(a.fadeOut, 0))));
  return a;
}

function addAudioClip(p) {
  const m = mediaById(p.mediaId);
  if (!m) throw new Error(`No media with id "${p.mediaId}"`);
  if (!isAudioMedia(m) && !m.hasAudio) throw new Error(`"${m.name}" has no sound`);
  const a = normalizeAudioClip({ id: `a${nextAudioClipId++}`, mediaId: p.mediaId, start: p.start ?? playheadMs,
    in: p.in ?? 0, out: p.out, volume: p.volume ?? 1, fadeIn: p.fadeIn ?? 0, fadeOut: p.fadeOut ?? 0 });
  pushHistory();
  audioClips.push(a);
  selectedAudioClipId = a.id;
  tlFocus = 'audio';
  projectChanged();
  return a;
}

function updateAudioClip(id, patch) {
  const a = audioClipById(id);
  if (!a) throw new Error(`No sound clip with id "${id}"`);
  pushHistory();
  Object.assign(a, stripUndefined(patch), { id, mediaId: a.mediaId });
  normalizeAudioClip(a);
  projectChanged();
  return a;
}

function removeAudioClip(id) {
  const i = audioClips.findIndex(a => a.id === id);
  if (i < 0) throw new Error(`No sound clip with id "${id}"`);
  pushHistory();
  audioClips.splice(i, 1);
  if (selectedAudioClipId === id) selectedAudioClipId = null;
  stopVoice(id);
  projectChanged();
}

function duplicateAudioClip(id) {
  const a = audioClipById(id);
  if (!a) throw new Error(`No sound clip with id "${id}"`);
  return addAudioClip({ ...a, start: a.start + audioClipLen(a) });
}

// Splits the sound under program time pMs; returns the right-hand part
function splitAudioClipAt(id, pMs) {
  const a = audioClipById(id);
  if (!a) throw new Error(`No sound clip with id "${id}"`);
  const local = Math.round(pMs - a.start);
  if (local < MIN_AUDIO_MS || audioClipLen(a) - local < MIN_AUDIO_MS) throw new Error('Move the playhead inside the sound to split it');
  pushHistory();
  const right = normalizeAudioClip({ ...a, id: `a${nextAudioClipId++}`, start: a.start + local, in: a.in + local, fadeIn: 0 });
  a.out = a.in + local;
  a.fadeOut = 0;
  normalizeAudioClip(a);
  audioClips.push(right);
  selectedAudioClipId = right.id;
  projectChanged();
  return right;
}

// Gain of a sound at ms into it (volume × fade in × fade out)
function audioClipGain(a, localMs) {
  let g = a.volume;
  if (a.fadeIn > 0 && localMs < a.fadeIn) g *= Math.max(0, localMs / a.fadeIn);
  const toEnd = audioClipLen(a) - localMs;
  if (a.fadeOut > 0 && toEnd < a.fadeOut) g *= Math.max(0, toEnd / a.fadeOut);
  return g;
}

// Trims a sound at program time pMs: 'start' drops what plays before pMs (the
// sound then starts there), 'end' what plays after it
function trimAudioClipAt(id, pMs, side) {
  const a = audioClipById(id);
  if (!a) throw new Error(`No sound clip with id "${id}"`);
  const local = Math.round(pMs - a.start);
  if (local < MIN_AUDIO_MS || audioClipLen(a) - local < MIN_AUDIO_MS) throw new Error('Move the playhead inside the sound to trim it');
  pushHistory();
  if (side === 'start') {
    a.start += local;
    a.in += local;
    a.fadeIn = 0;
  } else {
    a.out = a.in + local;
    a.fadeOut = 0;
  }
  normalizeAudioClip(a);
  projectChanged();
  return a;
}

// --- Waveforms ---

const PEAKS_PER_SEC = 50;
const mediaPeaks = new Map(); // mediaId → Float32Array (max |sample| per 20 ms)

async function buildPeaks(id) {
  const blob = mediaBlobs.get(id);
  if (!blob || mediaPeaks.has(id)) return;
  mediaPeaks.set(id, null);
  try {
    const ctx = new OfflineAudioContext(1, 1, 44100);
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const step = Math.max(1, Math.round(buf.sampleRate / PEAKS_PER_SEC));
    const n = Math.ceil(buf.length / step);
    const peaks = new Float32Array(n);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < n; i++) {
        let m = peaks[i];
        const end = Math.min(d.length, (i + 1) * step);
        for (let j = i * step; j < end; j += 4) {
          const v = d[j] < 0 ? -d[j] : d[j];
          if (v > m) m = v;
        }
        peaks[i] = m;
      }
    }
    // Normalised to the loudest moment so quiet files still show their shape
    let max = 0;
    for (const p of peaks) if (p > max) max = p;
    if (max > 0) for (let i = 0; i < n; i++) peaks[i] /= max;
    mediaPeaks.set(id, peaks);
    renderTimeline();
  } catch (err) {
    console.warn('[MCR audio] No waveform for', id, err);
  }
}

// Draws the waveform of a sound clip into a canvas of the bar's size
function drawWaveform(canvas, a, widthPx, heightPx) {
  const peaks = mediaPeaks.get(a.mediaId);
  const w = Math.max(1, Math.min(4000, Math.round(widthPx)));
  canvas.width = w;
  canvas.height = heightPx;
  canvas.style.width = widthPx + 'px';
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, heightPx);
  const mid = heightPx / 2;
  const len = audioClipLen(a);
  if (peaks) {
    g.fillStyle = 'rgba(190, 255, 225, 0.75)';
    for (let x = 0; x < w; x++) {
      const t0 = a.in + (x / w) * len, t1 = a.in + ((x + 1) / w) * len;
      let p = 0;
      for (let i = Math.floor(t0 / 1000 * PEAKS_PER_SEC); i <= Math.floor(t1 / 1000 * PEAKS_PER_SEC) && i < peaks.length; i++) {
        if (peaks[i] > p) p = peaks[i];
      }
      const h = Math.max(1, Math.min(1, p * audioClipGain(a, (x / w) * len)) * (heightPx - 4));
      g.fillRect(x, mid - h / 2, 1, h);
    }
  }
  // Volume line with the fades
  g.strokeStyle = 'rgba(255, 220, 120, 0.95)';
  g.lineWidth = 1.5;
  g.beginPath();
  const yOf = v => heightPx - 2 - Math.min(1, v / VOLUME_MAX) * (heightPx - 4);
  const pts = [[0, a.fadeIn ? 0 : a.volume], [a.fadeIn, a.volume], [len - a.fadeOut, a.volume], [len, a.fadeOut ? 0 : a.volume]];
  pts.forEach(([t, v], i) => {
    const x = (t / len) * w;
    if (i) g.lineTo(x, yOf(v)); else g.moveTo(x, yOf(v));
  });
  g.stroke();
}

// --- Playback: one <audio> per sound clip, kept in step with the playhead ---

const audioVoices = new Map(); // clipId → { el, gain, url }

function voiceFor(a) {
  let v = audioVoices.get(a.id);
  if (v && v.mediaId === a.mediaId) return v;
  if (v) stopVoice(a.id);
  const blob = mediaBlobs.get(a.mediaId);
  if (!blob) return null;
  ensureAudioCapture();
  const el = new Audio();
  el.preload = 'auto';
  const url = URL.createObjectURL(blob);
  el.src = url;
  const src = audioCtx.createMediaElementSource(el);
  const gain = audioCtx.createGain();
  src.connect(gain);
  gain.connect(audioCtx.destination);
  gain.connect(audioExportDestination);
  v = { el, gain, url, mediaId: a.mediaId };
  audioVoices.set(a.id, v);
  return v;
}

function stopVoice(id) {
  const v = audioVoices.get(id);
  if (!v) return;
  v.el.pause();
  v.el.removeAttribute('src');
  v.el.load();
  URL.revokeObjectURL(v.url);
  v.gain.disconnect();
  audioVoices.delete(id);
}

// Called every frame while playing (playing=true) and once on pause (false)
function syncAudioClips(playing) {
  for (const a of audioClips) {
    const local = playheadMs - a.start;
    const active = playing && local >= 0 && local < audioClipLen(a) - 15 && playheadMs < programDurationMs();
    const v = active ? voiceFor(a) : audioVoices.get(a.id);
    if (!v) continue;
    if (!active) {
      if (!v.el.paused) v.el.pause();
      continue;
    }
    const target = (a.in + local) / 1000;
    if (v.el.paused) {
      v.el.currentTime = target;
      const p = v.el.play();
      if (p && p.catch) p.catch(() => {});
    } else if (Math.abs(v.el.currentTime - target) > 0.12) {
      v.el.currentTime = target; // drifted (or the playhead jumped)
    }
    v.gain.gain.value = audioClipGain(a, local);
  }
  // Voices of deleted clips
  for (const id of audioVoices.keys()) if (!audioClipById(id)) stopVoice(id);
}

// --- Side panel (Clips tab, "Sounds" section) ---

function renderAudioPanel() {
  const el = document.getElementById('audioList');
  if (!el) return;
  document.getElementById('audioCount').textContent = audioClips.length ? `(${audioClips.length})` : '';
  el.innerHTML = '';
  if (!audioClips.length) {
    el.innerHTML = '<div class="text-hint">Import music or sound effects in the Media tab, then press “+ At playhead” or drag them onto the audio track.</div>';
    return;
  }
  for (const a of [...audioClips].sort((x, y) => x.start - y.start)) {
    const selected = a.id === selectedAudioClipId;
    const item = document.createElement('div');
    item.className = 'event-row' + (selected ? ' active' : '');
    item.innerHTML = `
      <div class="event-head">
        <span class="event-icon">🎵</span>
        <div class="event-main">
          <div class="event-title">${escapeHtml(mediaName(a.mediaId))}</div>
          <div class="event-sub">${fmtTime(a.start / 1000)} – ${fmtTime((a.start + audioClipLen(a)) / 1000)} · ${a.volume === 0 ? 'muted' : `vol ${Math.round(a.volume * 100)}%`}</div>
        </div>
      </div>
      ${selected ? `
      <div class="event-body">
        <div class="field-label">Volume <span class="a-vol-val">${Math.round(a.volume * 100)}%</span></div>
        <div class="text-row">
          <input type="range" class="a-volume clip-volume" min="0" max="200" step="5" value="${Math.round(a.volume * 100)}" aria-label="Sound volume">
          <button class="chip a-mute ${a.volume === 0 ? 'active' : ''}" title="Mute">${a.volume === 0 ? '🔇' : '🔊'}</button>
        </div>
        <div class="field-label">Fade in <span class="a-fin-val">${(a.fadeIn / 1000).toFixed(1)} s</span></div>
        <input type="range" class="a-fadein" min="0" max="5000" step="100" value="${a.fadeIn}" aria-label="Fade in">
        <div class="field-label">Fade out <span class="a-fout-val">${(a.fadeOut / 1000).toFixed(1)} s</span></div>
        <input type="range" class="a-fadeout" min="0" max="5000" step="100" value="${a.fadeOut}" aria-label="Fade out">
        <div class="text-row">
          <label>Starts at</label><input type="number" class="a-start" step="0.1" min="0" value="${(a.start / 1000).toFixed(2)}">
          <label>s</label>
        </div>
        <div class="text-actions">
          <button class="btn btn-sm a-dup">Duplicate</button>
          <button class="btn btn-sm btn-danger a-delete">Delete</button>
        </div>
      </div>` : ''}`;
    item.querySelector('.event-head').addEventListener('click', () => {
      selectedAudioClipId = selected ? null : a.id;
      tlFocus = 'audio';
      if (!selected) seekTo(a.start / 1000);
      renderAudioPanel();
      renderTimeline();
    });
    if (selected) {
      const guard = fn => { try { fn(); } catch (err) { flashSegmentsHint(err.message); } };
      const live = (sel, key, scale, label, fmt) => {
        const input = item.querySelector(sel);
        input.addEventListener('pointerdown', pushHistory);
        input.addEventListener('input', () => {
          a[key] = Number(input.value) * scale;
          normalizeAudioClip(a);
          item.querySelector(label).textContent = fmt(a[key]);
          renderTimeline();
        });
        input.addEventListener('change', () => projectChanged());
      };
      live('.a-volume', 'volume', 0.01, '.a-vol-val', v => Math.round(v * 100) + '%');
      live('.a-fadein', 'fadeIn', 1, '.a-fin-val', v => (v / 1000).toFixed(1) + ' s');
      live('.a-fadeout', 'fadeOut', 1, '.a-fout-val', v => (v / 1000).toFixed(1) + ' s');
      item.querySelector('.a-mute').addEventListener('click', () => guard(() => updateAudioClip(a.id, { volume: a.volume === 0 ? 1 : 0 })));
      item.querySelector('.a-start').addEventListener('change', e => guard(() => updateAudioClip(a.id, { start: parseFloat(e.target.value) * 1000 })));
      item.querySelector('.a-dup').addEventListener('click', () => guard(() => duplicateAudioClip(a.id)));
      item.querySelector('.a-delete').addEventListener('click', () => guard(() => removeAudioClip(a.id)));
    }
    el.appendChild(item);
  }
}
