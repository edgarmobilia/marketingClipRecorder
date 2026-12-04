'use strict';

// --- Sequence: media bin + clips on the main video track ---
// The project is a sequence of clips played one after another. A clip is a
// stretch [in, out) of one media file (the recording or an imported video),
// played at `speed` with `volume`. "Program time" is the time in the final
// video: the clips laid end to end.
//
// Zooms, texts, images and subtitles keep their times in the *source* time of
// the media they belong to (o.mediaId, default 'main'), so they stay glued to
// the footage when clips are trimmed, split, reordered or sped up.
//
// media: { id, kind: 'video' | 'audio', name, mime, durationMs, width, height, hasAudio }
// clip:  { id, mediaId, in, out, speed, volume, transition }   // in/out: ms of source time
//        transition: { type, duration } into this clip from the previous one (null = cut)

const MAIN_MEDIA = 'main';
const MIN_CLIP_MS = 100;
const SPEED_MIN = 0.1;
const SPEED_MAX = 16;
const VOLUME_MAX = 2;

let mediaList = [];   // project data (metadata only; blobs live in IndexedDB)
let clips = [];
let nextClipId = 1;
let nextMediaId = 1;
let selectedClipId = null;
let playheadMs = 0;   // program time of the preview

const mediaEls = new Map();    // mediaId → <video> (main → sourceVideo)
const mediaBlobs = new Map();  // mediaId → Blob
const mediaThumbs = new Map(); // mediaId → { stepMs, urls: [] }

// --- Media ---

function mediaById(id) {
  return mediaList.find(m => m.id === id) || null;
}

function mediaEl(id) {
  return id === MAIN_MEDIA ? sourceVideo : mediaEls.get(id) || null;
}

function mediaDurationMs(id) {
  const m = mediaById(id);
  if (m && m.durationMs) return m.durationMs;
  const el = mediaEl(id);
  return el && Number.isFinite(el.duration) ? el.duration * 1000 : 0;
}

function mediaName(id) {
  const m = mediaById(id);
  return m ? m.name : id;
}

function mediaInUse(id) {
  return clips.some(c => c.mediaId === id) || audioClips.some(a => a.mediaId === id);
}

function isAudioMedia(m) {
  return !!m && m.kind === 'audio';
}

// The recording: always the first media entry
function ensureMainMedia(name) {
  const durationMs = Math.round((sourceVideo.duration || 0) * 1000);
  let m = mediaById(MAIN_MEDIA);
  if (!m) {
    m = { id: MAIN_MEDIA, name: name || 'Recording', mime: mimeType, hasAudio: true };
    mediaList.unshift(m);
  }
  m.durationMs = durationMs;
  m.width = sourceVideo.videoWidth;
  m.height = sourceVideo.videoHeight;
  if (name) m.name = name;
  mediaBlobs.set(MAIN_MEDIA, videoBlob);
}

function waitForMetadata(el) {
  return new Promise((resolve, reject) => {
    if (el.readyState >= 1) return resolve();
    el.addEventListener('loadedmetadata', () => resolve(), { once: true });
    el.addEventListener('error', () => reject(new Error('This browser cannot play that video')), { once: true });
  });
}

// MediaRecorder WebM files report Infinity until Chrome scans to the end
function finiteDuration(el) {
  if (Number.isFinite(el.duration)) return Promise.resolve();
  return new Promise((resolve) => {
    el.addEventListener('durationchange', function onChange() {
      if (!Number.isFinite(el.duration)) return;
      el.removeEventListener('durationchange', onChange);
      el.currentTime = 0;
      resolve();
    });
    el.currentTime = 1e101;
  });
}

function createMediaElement(id, blob, tag = 'video') {
  const el = document.createElement(tag);
  el.preload = 'auto';
  el.playsInline = true;
  el.src = URL.createObjectURL(blob);
  el.style.display = 'none';
  document.body.appendChild(el);
  mediaEls.set(id, el);
  mediaBlobs.set(id, blob);
  return el;
}

// Imported media are loaded from IndexedDB when the project opens
async function loadMediaElements() {
  for (const m of mediaList) {
    if (m.id === MAIN_MEDIA || mediaEls.has(m.id)) continue;
    const blob = await idbGet(`media:${m.id}`).catch(() => null);
    if (!blob) { console.warn('[MCR media] Missing file for', m.id, m.name); continue; }
    const el = createMediaElement(m.id, blob, isAudioMedia(m) ? 'audio' : 'video');
    try { await waitForMetadata(el); await finiteDuration(el); } catch (err) { console.warn(err); }
    if (isAudioMedia(m)) buildPeaks(m.id);
  }
}

async function probeAudio(blob) {
  try {
    const MB = await import('./lib/mediabunny.min.mjs');
    const input = new MB.Input({ source: new MB.BlobSource(blob), formats: MB.ALL_FORMATS });
    try { return !!(await input.getPrimaryAudioTrack()); } finally { input.dispose(); }
  } catch {
    return true; // unknown: assume it has audio, the export checks again
  }
}

const VIDEO_FILE_RE = /\.(mp4|webm|mov|mkv|m4v)$/i;
const AUDIO_FILE_RE = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i;
const AUDIO_EXT_MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
  oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', weba: 'audio/webm' };

function isVideoFile(f) {
  return (f.type || '').startsWith('video/') || VIDEO_FILE_RE.test(f.name || '');
}

function isAudioFile(f) {
  return (f.type || '').startsWith('audio/') || AUDIO_FILE_RE.test(f.name || '');
}

function isMediaFile(f) {
  return isVideoFile(f) || isAudioFile(f);
}

// Adds a video to the media bin (not to the timeline). Not an undo step:
// the file stays in the bin until the user removes it
async function importMedia(blob, name = '') {
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  const type = blob.type || AUDIO_EXT_MIME[ext] ||
    (/\.webm$/i.test(name) ? 'video/webm' : /\.mov$/i.test(name) ? 'video/quicktime' : 'video/mp4');
  const audio = type.startsWith('audio/');
  if (!audio && !type.startsWith('video/')) throw new Error(`"${name || 'That file'}" is not a video or a sound.`);
  const typed = blob.type === type ? blob : new Blob([blob], { type });
  const id = `m${nextMediaId++}`;
  const el = createMediaElement(id, typed, audio ? 'audio' : 'video');
  try {
    await waitForMetadata(el);
    await finiteDuration(el);
  } catch (err) {
    el.remove();
    mediaEls.delete(id);
    mediaBlobs.delete(id);
    throw new Error(`Cannot open "${name}": ${err.message}. ${audio ? 'Use MP3, WAV, M4A or OGG.' : 'Convert it to MP4 (H.264) or WebM.'}`);
  }
  const m = audio
    ? { id, kind: 'audio', name: name || `Sound ${id.slice(1)}`, mime: type, durationMs: Math.round(el.duration * 1000), hasAudio: true }
    : {
      id, kind: 'video', name: name || `Video ${id.slice(1)}`, mime: type,
      durationMs: Math.round(el.duration * 1000), width: el.videoWidth, height: el.videoHeight,
      hasAudio: await probeAudio(typed),
    };
  await idbPut(`media:${id}`, typed);
  mediaList.push(m);
  if (audio) buildPeaks(id);
  else buildThumbnails(id);
  projectChanged();
  return m;
}

// Only media no clip uses can leave the bin
function removeMedia(id) {
  if (id === MAIN_MEDIA) throw new Error('The recording cannot be removed from the bin');
  if (mediaInUse(id)) throw new Error('That file is on the timeline; delete its clips first');
  const i = mediaList.findIndex(m => m.id === id);
  if (i < 0) throw new Error(`No media with id "${id}"`);
  mediaList.splice(i, 1);
  projectChanged();
}

async function clearMediaAssets() {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('recordings', 'readwrite');
    const store = tx.objectStore('recordings');
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result) if (typeof k === 'string' && k.startsWith('media:')) store.delete(k);
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// --- Thumbnails (filmstrip on the video track) ---

const THUMB_W = 96;
const THUMB_MAX = 60;

async function buildThumbnails(id) {
  const blob = mediaBlobs.get(id);
  if (!blob || mediaThumbs.has(id) || isAudioMedia(mediaById(id))) return;
  const entry = { stepMs: 1000, urls: [] };
  mediaThumbs.set(id, entry);
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = URL.createObjectURL(blob);
  try {
    await waitForMetadata(v);
    await finiteDuration(v);
    const dur = v.duration * 1000;
    const count = Math.max(1, Math.min(THUMB_MAX, Math.ceil(dur / 1000)));
    entry.stepMs = dur / count;
    const c = document.createElement('canvas');
    c.width = THUMB_W;
    c.height = Math.max(1, Math.round(THUMB_W * (v.videoHeight || 9) / (v.videoWidth || 16)));
    const g = c.getContext('2d');
    for (let i = 0; i < count; i++) {
      await new Promise(r => {
        v.addEventListener('seeked', r, { once: true });
        v.currentTime = Math.min(v.duration - 0.05, (i + 0.5) * entry.stepMs / 1000);
      });
      g.drawImage(v, 0, 0, c.width, c.height);
      entry.urls[i] = c.toDataURL('image/jpeg', 0.6);
      if (i % 6 === 5 || i === count - 1) scheduleTimelineRender();
    }
  } catch (err) {
    console.warn('[MCR media] Thumbnails failed for', id, err);
  } finally {
    URL.revokeObjectURL(v.src);
  }
}

function thumbAt(mediaId, srcMs) {
  const t = mediaThumbs.get(mediaId);
  if (!t || !t.urls.length) return null;
  const i = Math.max(0, Math.min(t.urls.length - 1, Math.floor(srcMs / t.stepMs)));
  return t.urls[i] || null;
}

// --- Clips: model ---

function clipLen(c) {
  return (c.out - c.in) / c.speed;
}

// Length of the transition INTO clip i (it overlaps the end of clip i-1):
// at most half of either clip, so a clip is never covered by two transitions
function transitionMs(i) {
  const c = clips[i];
  if (!i || !c || !c.transition || !c.transition.type || c.transition.type === 'none') return 0;
  const room = Math.min(clipLen(clips[i - 1]), clipLen(c)) / 2;
  return Math.max(0, Math.min(c.transition.duration || 0, room));
}

// [{ clip, index, start, end, tr, alt }] in program time. tr: transition
// into this clip (overlap with the previous one). alt: plays on the media's
// second element, because the previous clip uses the same file during the overlap
function clipLayout() {
  let end = 0;
  const out = [];
  clips.forEach((clip, index) => {
    const tr = transitionMs(index);
    const start = end - tr;
    end = start + clipLen(clip);
    const prev = out[index - 1];
    const alt = !!(tr > 0 && prev && prev.clip.mediaId === clip.mediaId && !prev.alt);
    out.push({ clip, index, start, end, tr, alt });
  });
  return out;
}

function programDurationMs() {
  const lay = clipLayout();
  return lay.length ? lay[lay.length - 1].end : 0;
}

function clipById(id) {
  return clips.find(c => c.id === id) || null;
}

function clipStartMs(clip) {
  const l = clipLayout().find(x => x.clip === clip);
  return l ? l.start : 0;
}

// Where one layout entry is at program time pMs
function frameOf(l, pMs) {
  const c = l.clip;
  const local = Math.min(Math.max(0, pMs - l.start), l.end - l.start);
  // The last instant of a clip shows its final frame, not the next file's first
  const srcMs = Math.min(c.out - 1, c.in + local * c.speed);
  return { clip: c, index: l.index, start: l.start, srcMs, mediaId: c.mediaId, alt: l.alt };
}

// Program time → { clip, index, start, srcMs, mediaId, alt, trans? } (clamped
// to the sequence). During a transition, trans = { from, to, k, type } and the
// main fields describe the clip that dominates (from until halfway, then to).
function locate(pMs) {
  if (!clips.length) return null;
  const lay = clipLayout();
  for (let i = 0; i < lay.length; i++) {
    const l = lay[i], n = lay[i + 1];
    if (pMs < l.end || i === lay.length - 1) {
      if (n && n.tr > 0 && pMs >= n.start) {
        const from = frameOf(l, pMs), to = frameOf(n, pMs);
        const k = Math.min(1, Math.max(0, (pMs - n.start) / n.tr));
        return { ...(k < 0.5 ? from : to), trans: { from, to, k, type: n.clip.transition.type } };
      }
      return frameOf(l, pMs);
    }
  }
  return null;
}

// Source time of a media → program time where it first plays (null if not on the timeline)
function toProgramMs(mediaId, srcMs) {
  for (const l of clipLayout()) {
    const c = l.clip;
    if (c.mediaId === mediaId && srcMs >= c.in && srcMs < c.out) return l.start + (srcMs - c.in) / c.speed;
  }
  return null;
}

// Like toProgramMs, but a time that is not on the timeline goes to the nearest
// point that is (the start of the next kept stretch, else the end of the last one)
function toProgramMsNear(mediaId, srcMs) {
  const exact = toProgramMs(mediaId, srcMs);
  if (exact !== null) return exact;
  let best = null, bestD = Infinity;
  for (const l of clipLayout()) {
    const c = l.clip;
    if (c.mediaId !== mediaId) continue;
    const cand = srcMs < c.in ? [c.in, l.start] : [c.out, l.end];
    const d = Math.abs(cand[0] - srcMs);
    if (d < bestD) { bestD = d; best = cand[1]; }
  }
  return best ?? 0;
}

// A source-time range of one media → where it shows on the timeline: the
// first clip that plays it, extended through the clips right after it that
// keep playing the same footage. Null when none of it is on the timeline.
function spanToProgram(mediaId, s, e) {
  const lay = clipLayout();
  for (let i = 0; i < lay.length; i++) {
    const { clip: c, start } = lay[i];
    if (c.mediaId !== mediaId || e <= c.in || s >= c.out) continue;
    const ps = start + (Math.max(s, c.in) - c.in) / c.speed;
    let pe = start + (Math.min(e, c.out) - c.in) / c.speed;
    let prev = c;
    for (let j = i + 1; j < lay.length; j++) {
      const n = lay[j].clip;
      if (n.mediaId !== mediaId || n.in < prev.in || n.in >= e || e <= prev.out) break;
      pe = lay[j].start + (Math.min(e, n.out) - n.in) / n.speed;
      prev = n;
    }
    return { ps, pe, clip: c };
  }
  return null;
}

function normalizeClip(c) {
  const dur = mediaDurationMs(c.mediaId) || Infinity;
  c.in = Math.max(0, Math.round(Number(c.in) || 0));
  c.out = Math.round(Number.isFinite(Number(c.out)) ? Number(c.out) : dur);
  c.out = Math.min(dur, c.out);
  if (c.out - c.in < MIN_CLIP_MS) {
    c.in = Math.max(0, Math.min(c.in, dur - MIN_CLIP_MS));
    c.out = Math.min(dur, c.in + MIN_CLIP_MS);
  }
  const sp = Number(c.speed);
  c.speed = Number.isFinite(sp) && sp > 0 ? Math.round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, sp)) * 100) / 100 : 1;
  const vol = Number(c.volume);
  c.volume = Number.isFinite(vol) ? Math.round(Math.min(VOLUME_MAX, Math.max(0, vol)) * 100) / 100 : 1;
  c.transition = normalizeTransition(c.transition);
  return c;
}

function makeClip(p) {
  if (!mediaById(p.mediaId)) throw new Error(`No media with id "${p.mediaId}"`);
  if (isAudioMedia(mediaById(p.mediaId))) throw new Error(`"${mediaName(p.mediaId)}" is a sound: put it on the audio track`);
  return normalizeClip({ id: `v${nextClipId++}`, mediaId: p.mediaId, in: p.in ?? 0, out: p.out, speed: p.speed ?? 1, volume: p.volume ?? 1 });
}

// Old projects stored cuts / speed-ups as "segments" over the recording:
// turn them into the equivalent clips (1× stretches + sped-up ones, cuts dropped)
function clipsFromSegments(segs, durMs) {
  const out = [];
  let pos = 0;
  for (const sg of [...segs].sort((a, b) => a.start - b.start)) {
    if (sg.start > pos) out.push({ in: pos, out: sg.start, speed: 1 });
    if (sg.speed > 0) out.push({ in: sg.start, out: sg.end, speed: sg.speed });
    pos = Math.max(pos, sg.end);
  }
  if (pos < durMs) out.push({ in: pos, out: durMs, speed: 1 });
  return out.filter(c => c.out - c.in >= 1).map(c => makeClip({ mediaId: MAIN_MEDIA, ...c }));
}

// Called once the recording's duration is known
function initSequence(sourceName) {
  ensureMainMedia(sourceName);
  const durMs = mediaDurationMs(MAIN_MEDIA);
  if (!clips.length && legacySegments) {
    clips = clipsFromSegments(legacySegments, durMs);
    legacySegments = null;
  }
  if (!clips.length) clips = [makeClip({ mediaId: MAIN_MEDIA, in: 0, out: durMs })];
  for (const c of clips) normalizeClip(c);
  buildThumbnails(MAIN_MEDIA);
  for (const m of mediaList) if (m.id !== MAIN_MEDIA) buildThumbnails(m.id);
  for (const a of audioClips) normalizeAudioClip(a);
}

let legacySegments = null; // segments of a project saved before clips existed

// --- Clips: edits (each one undoable) ---

function insertClip({ mediaId, in: inMs = 0, out, speed, volume, index, atMs }) {
  const c = makeClip({ mediaId, in: inMs, out, speed, volume });
  pushHistory();
  let i = clips.length;
  if (Number.isInteger(index)) i = Math.max(0, Math.min(clips.length, index));
  else if (Number.isFinite(atMs)) i = insertionIndexAt(atMs, true);
  clips.splice(i, 0, c);
  selectedClipId = c.id;
  projectChanged();
  return c;
}

// Index where something dropped at program time pMs goes. split=true cuts the
// clip under pMs in two (insert exactly there); otherwise the nearest boundary
function insertionIndexAt(pMs, split = false) {
  const lay = clipLayout();
  for (const l of lay) {
    if (pMs < l.end) {
      if (split && pMs - l.start > MIN_CLIP_MS && l.end - pMs > MIN_CLIP_MS) {
        splitClipNoHistory(l.clip, pMs - l.start);
        return l.index + 1;
      }
      return pMs - l.start < (l.end - l.start) / 2 ? l.index : l.index + 1;
    }
  }
  return clips.length;
}

function splitClipNoHistory(c, localMs) {
  const at = Math.round(c.in + localMs * c.speed);
  if (at - c.in < MIN_CLIP_MS || c.out - at < MIN_CLIP_MS) throw new Error('Too close to the edge of the clip to split there');
  const right = { ...c, id: `v${nextClipId++}`, in: at, transition: null };
  c.out = at;
  clips.splice(clips.indexOf(c) + 1, 0, right);
  return right;
}

// Splits the clip under program time pMs; returns the right-hand part
function splitClipAt(pMs) {
  const loc = locate(pMs);
  if (!loc) throw new Error('The timeline is empty');
  const local = pMs - loc.start;
  const at = Math.round(loc.clip.in + local * loc.clip.speed);
  if (at - loc.clip.in < MIN_CLIP_MS || loc.clip.out - at < MIN_CLIP_MS) {
    throw new Error('Move the playhead inside a clip (not on its edge) to split it');
  }
  pushHistory();
  const right = splitClipNoHistory(loc.clip, local);
  selectedClipId = right.id;
  projectChanged();
  return right;
}

// Ripple trim at program time pMs: side 'start' drops the clip's part before
// pMs (what follows moves up), 'end' drops the part after it. Returns
// { clip, removedMs, at } — at: program time where the cut now sits
function trimClipAt(pMs, side) {
  if (side !== 'start' && side !== 'end') throw new Error('side must be "start" or "end"');
  const loc = locate(pMs);
  if (!loc) throw new Error('The timeline is empty');
  const c = loc.clip;
  const at = Math.round(c.in + (pMs - loc.start) * c.speed);
  if (at - c.in < MIN_CLIP_MS || c.out - at < MIN_CLIP_MS) {
    throw new Error('Move the playhead inside a clip (not on its edge) to trim it');
  }
  pushHistory();
  const removedMs = side === 'start' ? (at - c.in) / c.speed : (c.out - at) / c.speed;
  if (side === 'start') c.in = at; else c.out = at;
  normalizeClip(c);
  selectedClipId = c.id;
  projectChanged();
  return { clip: c, removedMs, at: side === 'start' ? clipStartMs(c) : clipStartMs(c) + clipLen(c) };
}

function updateClip(id, patch) {
  const c = clipById(id);
  if (!c) throw new Error(`No clip with id "${id}"`);
  pushHistory();
  Object.assign(c, stripUndefined(patch), { id, mediaId: c.mediaId });
  normalizeClip(c);
  projectChanged();
  return c;
}

function removeClip(id) {
  const i = clips.findIndex(c => c.id === id);
  if (i < 0) throw new Error(`No clip with id "${id}"`);
  if (clips.length === 1) throw new Error('The timeline needs at least one clip');
  pushHistory();
  clips.splice(i, 1);
  if (selectedClipId === id) selectedClipId = clips[Math.min(i, clips.length - 1)].id;
  projectChanged();
}

function moveClip(id, toIndex) {
  const i = clips.findIndex(c => c.id === id);
  if (i < 0) throw new Error(`No clip with id "${id}"`);
  const j = Math.max(0, Math.min(clips.length - 1, toIndex));
  if (i === j) return clips[i];
  pushHistory();
  const [c] = clips.splice(i, 1);
  clips.splice(j, 0, c);
  projectChanged();
  return c;
}

function duplicateClip(id) {
  const i = clips.findIndex(c => c.id === id);
  if (i < 0) throw new Error(`No clip with id "${id}"`);
  pushHistory();
  const copy = { ...clips[i], id: `v${nextClipId++}`, transition: clips[i].transition && { ...clips[i].transition } };
  clips.splice(i + 1, 0, copy);
  selectedClipId = copy.id;
  projectChanged();
  return copy;
}

// Cut (speed 0) or speed up / slow down a source-time range of one media,
// wherever it plays on the timeline (the old "segment" edit, used by Claude
// and by "Speed up idle parts"). Returns the clips that now cover the range.
function applySourceRange(mediaId, start, end, speed, { history = true } = {}) {
  start = Math.round(start);
  end = Math.round(end);
  if (end - start < MIN_CLIP_MS) throw new Error('The range is too short');
  if (!clips.some(c => c.mediaId === mediaId && start < c.out && end > c.in)) {
    throw new Error('That range is not on the timeline');
  }
  if (history) pushHistory();
  // Split the clips that straddle the range edges
  const pieces = new Set(); // ids of the parts this edit cut, which may be rejoined
  for (const edge of [start, end]) {
    for (const c of [...clips]) {
      if (c.mediaId === mediaId && edge - c.in >= 1 && c.out - edge >= 1) {
        const right = { ...c, id: `v${nextClipId++}`, in: edge, transition: null };
        c.out = edge;
        clips.splice(clips.indexOf(c) + 1, 0, right);
        pieces.add(c.id).add(right.id);
      }
    }
  }
  const inside = clips.filter(c => c.mediaId === mediaId && c.in >= start && c.out <= end);
  if (speed === 0) {
    if (inside.length === clips.length) throw new Error('That would cut the whole video');
    clips = clips.filter(c => !inside.includes(c));
  } else {
    for (const c of inside) c.speed = speed;
  }
  mergeAdjacentClips(pieces);
  if (history) projectChanged();
  return speed === 0 ? [] : clips.filter(c => c.mediaId === mediaId && c.in < end && c.out > start);
}

// Neighbouring pieces a range edit cut that still continue the same footage
// with the same settings become one clip again (splits made by hand stay)
function mergeAdjacentClips(pieces) {
  for (let i = clips.length - 1; i > 0; i--) {
    const a = clips[i - 1], b = clips[i];
    if (pieces.has(a.id) && pieces.has(b.id) && !b.transition && a.mediaId === b.mediaId && a.out === b.in && a.speed === b.speed && a.volume === b.volume) {
      a.out = b.out;
      if (selectedClipId === b.id) selectedClipId = a.id;
      clips.splice(i, 1);
    }
  }
}

// --- Where "now" is, for things added at the playhead ---

function playheadAnchor() {
  const loc = locate(playheadMs);
  return loc ? { mediaId: loc.mediaId, srcMs: Math.round(loc.srcMs), clip: loc.clip } : { mediaId: MAIN_MEDIA, srcMs: 0, clip: null };
}

// --- Audio routing (preview + real-time export fallback) ---
// Each media element goes through its own gain node, so clip volume can go
// above 100 %, two clips can cross-fade, and the real-time export can capture
// every clip's sound

const elGains = new Map(); // element → GainNode

function elementGain(el) {
  if (elGains.has(el)) return elGains.get(el);
  ensureAudioCapture();
  let gain;
  if (el === sourceVideo) {
    gain = mainGainNode;
  } else {
    gain = audioCtx.createGain();
    audioCtx.createMediaElementSource(el).connect(gain);
    gain.connect(audioCtx.destination);
    gain.connect(audioExportDestination);
  }
  elGains.set(el, gain);
  return gain;
}

// Kept for callers that think in media: the main element's gain
function mediaGain(id) {
  const el = mediaEl(id);
  return el ? elementGain(el) : null;
}

// Second element per media: plays a clip whose neighbour uses the same file
// during a transition (one element cannot show two times at once)
const shadowEls = new Map();

function shadowEl(id) {
  if (shadowEls.has(id)) return shadowEls.get(id);
  const blob = mediaBlobs.get(id) || (id === MAIN_MEDIA ? videoBlob : null);
  if (!blob) return mediaEl(id);
  const el = document.createElement('video');
  el.preload = 'auto';
  el.playsInline = true;
  el.src = URL.createObjectURL(blob);
  el.style.display = 'none';
  document.body.appendChild(el);
  shadowEls.set(id, el);
  return el;
}

function frameEl(f) {
  return f.alt ? shadowEl(f.mediaId) : mediaEl(f.mediaId);
}

function allMediaEls() {
  return [sourceVideo, ...mediaEls.values(), ...shadowEls.values()];
}

// Speed-ups and slow motion are silent (as in the export): pitch-shifted
// demo audio sounds broken, and the export has no time-stretching yet
function setElVolume(el, c, k = 1) {
  const v = (c.speed === 1 ? c.volume : 0) * k;
  const g = elementGain(el);
  if (g) g.gain.value = v;
  else el.volume = Math.min(1, v);
}

function applyClipAudio(c) {
  const l = clipLayout().find(x => x.clip === c);
  if (l) setElVolume(frameEl(frameOf(l, l.start)), c);
}

// --- Player ---
// The clip in `playingClip` drives the clock. During a transition the next
// clip's element plays alongside it; at the end of the clip it takes over.

let playingClip = null;

function isSequencePlaying() {
  return !!playingClip;
}

function startEl(el, c, srcMs, k = 1) {
  if (Math.abs(el.currentTime * 1000 - srcMs) > 40) el.currentTime = srcMs / 1000;
  el.playbackRate = Math.min(16, Math.max(0.0625, c.speed));
  setElVolume(el, c, k);
  if (el.paused) {
    const p = el.play();
    if (p && p.catch) p.catch(() => {});
  }
}

function playSequence() {
  if (!clips.length) return;
  if (playheadMs >= programDurationMs() - 30) playheadMs = 0;
  const loc = locate(playheadMs);
  const driver = loc.trans ? loc.trans.from : loc;
  for (const el of allMediaEls()) if (!el.paused) el.pause();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  playingClip = driver.clip;
  startEl(frameEl(driver), driver.clip, driver.srcMs);
}

function pauseSequence() {
  for (const el of allMediaEls()) if (!el.paused) el.pause();
  playingClip = null;
}

// Called every animation frame while playing: advances the playhead from the
// driving element's clock, runs transitions and hands over at clip ends.
// Returns false when the sequence reached its end.
function tickSequence() {
  const c = playingClip;
  if (!c) return false;
  const lay = clipLayout();
  const l = lay.find(x => x.clip === c);
  if (!l) { pauseSequence(); return false; }
  const el = frameEl(frameOf(l, l.start));
  const src = el.currentTime * 1000;
  const next = lay[l.index + 1];
  playheadMs = l.start + Math.max(0, src - c.in) / c.speed;

  if (src >= c.out - 8 || el.ended) {
    if (!next) {
      pauseSequence();
      playheadMs = programDurationMs();
      el.currentTime = Math.max(0, (c.out - 1) / 1000);
      return false;
    }
    playheadMs = l.end;
    const nf = frameOf(next, playheadMs);
    const nel = frameEl(nf);
    if (nel !== el) el.pause();
    playingClip = next.clip;
    startEl(nel, next.clip, nf.srcMs);
    return true;
  }

  if (next && next.tr > 0 && playheadMs >= next.start) {
    // Transition: both clips play, their sound cross-fades
    const k = Math.min(1, (playheadMs - next.start) / next.tr);
    const nf = frameOf(next, playheadMs);
    startEl(frameEl(nf), next.clip, nf.srcMs, k);
    setElVolume(el, c, 1 - k);
  } else if (next && (l.end - playheadMs) < 600) {
    // Warm up the next clip's file so the hand-over doesn't stall
    const nel = frameEl(frameOf(next, next.start));
    if (nel !== el && nel.paused && Math.abs(nel.currentTime * 1000 - next.clip.in) > 40 && !nel.seeking) {
      nel.currentTime = next.clip.in / 1000;
    }
  }
  return true;
}

function seekEl(el, t) {
  if (Math.abs(el.currentTime - t) < 0.001 && el.readyState >= 2 && !el.seeking) return Promise.resolve();
  return new Promise(resolve => {
    el.addEventListener('seeked', () => resolve(), { once: true });
    el.currentTime = t;
  });
}

// Positions the right element(s) for program time pMs; resolves once ready
function cueSequence(pMs) {
  playheadMs = Math.max(0, Math.min(programDurationMs(), pMs));
  const loc = locate(playheadMs);
  if (!loc) return Promise.resolve(null);
  const frames = loc.trans ? [loc.trans.from, loc.trans.to] : [loc];
  return Promise.all(frames.map(f => {
    const el = frameEl(f);
    return el ? seekEl(el, f.srcMs / 1000) : null;
  })).then(() => loc);
}

// --- Persistence helpers ---

function sequenceSnapshot() {
  return { mediaList, clips, nextClipId, nextMediaId, audioClips, nextAudioClipId };
}

function applySequenceSnapshot(snap) {
  // Importing is not an undo step: media the snapshot doesn't know stay in the bin
  if (snap.mediaList) mediaList = [...snap.mediaList, ...mediaList.filter(m => !snap.mediaList.some(x => x.id === m.id))];
  nextMediaId = Math.max(nextMediaId, snap.nextMediaId || 1);
  if (snap.clips && snap.clips.length) {
    clips = snap.clips;
    legacySegments = null;
  } else if (!clips.length && snap.segments && snap.segments.length) {
    legacySegments = snap.segments; // converted once the recording's length is known
  }
  nextClipId = Math.max(nextClipId, snap.nextClipId || clips.length + 1);
  audioClips = (snap.audioClips || []).map(normalizeAudioClip);
  nextAudioClipId = Math.max(nextAudioClipId, snap.nextAudioClipId || audioClips.length + 1);
  if (selectedAudioClipId && !audioClips.some(a => a.id === selectedAudioClipId)) selectedAudioClipId = null;
  if (selectedClipId && !clipById(selectedClipId)) selectedClipId = null;
  // Restoring an undo step while the editor is open: durations are known
  if (sourceVideo.duration && legacySegments) initSequence();
}
