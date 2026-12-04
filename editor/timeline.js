'use strict';

// --- Multi-track timeline (the human editing surface) ---
// Program time (the final video) laid out left to right, one row per kind of
// thing: texts, images, subtitles, camera (zooms + shots) and the video track
// with its clips. Everything here edits the same project data Claude edits
// through the bridge; this file only draws it and turns mouse/keyboard
// gestures into those edits.
//
// Video track: click = select + move the playhead, drag = reorder, drag an
// edge = trim, right-click = menu, drop a video from the media bin or the
// desktop = insert. Other tracks: drag a bar to move it, its edges to retime.

const TL_SNAP_PX = 8;
const TL_MIN_PX_PER_SEC = 4;
const TL_MAX_PX_PER_SEC = 600;
const LANE_H = 22;
const VIDEO_TRACK_H = 58;

const tlScroll = document.getElementById('tlScroll');
const tlContent = document.getElementById('timeline');
const tlRuler = document.getElementById('tlRuler');
const tlTracks = document.getElementById('tlTracks');
const tlHeads = document.getElementById('tlHeads');
const tlPlayhead = document.getElementById('tlPlayhead');
const tlSnapLine = document.getElementById('tlSnapLine');
const tlDropMarker = document.getElementById('tlDropMarker');

let pxPerSec = 60;
let tlFitMode = true;       // zoom follows the window until the user zooms
let tlSnap = true;
let tlFocus = 'clip';       // what Delete / the toolbar act on: 'clip' | 'text' | 'image' | 'sub' | 'zoom' | 'shot'
let selectedShotId = null;
let tlRenderQueued = false;
let tlDragging = null;      // active drag; renders during it skip the expensive parts

const pxPerMs = () => pxPerSec / 1000;
const msToX = ms => ms * pxPerMs();
const xToMs = x => x / pxPerMs();

const TRACKS = [
  { key: 'text', label: 'Text', icon: 'T', tip: 'Add a caption at the playhead',
    add: () => { addText({ style: 'caption', text: NEW_TEXT.caption }); switchTab('texts'); } },
  { key: 'image', label: 'Images', icon: '🖼', tip: 'Add a picture at the playhead',
    add: () => { switchTab('images'); document.getElementById('imageFileInput').click(); } },
  { key: 'sub', label: 'Subtitles', icon: '💬', tip: 'Add a subtitle at the playhead',
    add: () => { switchTab('subtitles'); document.getElementById('subAddBtn').click(); } },
  { key: 'camera', label: 'Camera', icon: '🎥', tip: 'Zooms on clicks and director shots — open the Zooms tab',
    add: () => switchTab('events') },
  { key: 'video', label: 'Video', icon: '🎞', tip: 'Import videos into the media bin',
    add: () => { switchTab('media'); document.getElementById('mediaInput').click(); } },
];

// --- Render scheduling ---

function renderTimeline() {
  if (tlRenderQueued) return;
  tlRenderQueued = true;
  requestAnimationFrame(() => {
    tlRenderQueued = false;
    drawTimeline();
  });
}

const scheduleTimelineRender = renderTimeline;

function fitZoom() {
  const dur = Math.max(1, programDurationMs() / 1000);
  const w = Math.max(200, tlScroll.clientWidth - 40);
  return Math.min(TL_MAX_PX_PER_SEC, Math.max(TL_MIN_PX_PER_SEC, w / dur));
}

function setZoom(next, anchorMs = playheadMs) {
  const anchorX = msToX(anchorMs) - tlScroll.scrollLeft;
  pxPerSec = Math.min(TL_MAX_PX_PER_SEC, Math.max(TL_MIN_PX_PER_SEC, next));
  tlFitMode = false;
  drawTimeline();
  tlScroll.scrollLeft = Math.max(0, msToX(anchorMs) - anchorX);
  syncZoomControls();
}

function syncZoomControls() {
  const z = document.getElementById('tlZoom');
  z.value = Math.round(Math.log(pxPerSec / TL_MIN_PX_PER_SEC) / Math.log(TL_MAX_PX_PER_SEC / TL_MIN_PX_PER_SEC) * 100);
  document.getElementById('tlFit').classList.toggle('active', tlFitMode);
}

// --- Items per track (program-time spans) ---

function laneLayout(items) {
  const laneEnds = [];
  for (const it of items.sort((a, b) => a.ps - b.ps)) {
    let lane = laneEnds.findIndex(end => end <= it.ps + 1);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = it.pe;
    it.lane = lane;
  }
  return Math.max(1, laneEnds.length);
}

function trackItems(key) {
  const out = [];
  const push = (kind, obj, s, e, label, extra = {}) => {
    const span = spanToProgram(itemMedia(obj), s, e);
    if (span) out.push({ kind, obj, ps: span.ps, pe: Math.max(span.pe, span.ps + 1), clip: span.clip, label, ...extra });
  };
  if (key === 'text') for (const o of overlays) push('text', o, o.start, o.end, o.text || '(empty)', { active: o.id === selectedTextId });
  if (key === 'image') for (const im of images) {
    const a = imageAssets.get(im.asset);
    push('image', im, im.start, im.end, (a && a.name) || 'Image', { active: im.id === selectedImageId });
  }
  if (key === 'sub') for (const c of subtitles) push('sub', c, c.start, c.end, c.text, { active: c.id === selectedSubtitleId });
  if (key === 'camera') {
    for (const sh of shots) {
      push('shot', sh, sh.start, sh.end, `🎥 ${sh.scale === 1 ? 'Wide' : sh.scale.toFixed(1) + '×'}`, { active: sh.id === selectedShotId });
    }
    clicks.forEach((c, i) => {
      const z = zoomTimes(c);
      const span = spanToProgram(MAIN_MEDIA, Math.max(0, z.start), z.end);
      const at = toProgramMs(MAIN_MEDIA, c.t);
      if (!span && at === null) return;
      out.push({
        kind: 'zoom', obj: c, index: i, ps: span ? span.ps : at, pe: span ? span.pe : at + 1, clip: span && span.clip,
        at, label: eventLabel(c, i), active: i === selectedClickIdx, disabled: !c.enabled,
      });
    });
  }
  return out;
}

// --- Drawing ---

function drawTimeline() {
  if (!editorReady) return;
  if (tlFitMode) pxPerSec = fitZoom();
  const durMs = programDurationMs();
  const width = Math.max(tlScroll.clientWidth, msToX(durMs) + 240);
  tlContent.style.width = width + 'px';

  drawRuler(width);

  tlTracks.innerHTML = '';
  tlHeads.innerHTML = '<div class="tl-head-spacer"></div>';
  for (const t of TRACKS) {
    const row = document.createElement('div');
    row.className = `tl-track tl-track-${t.key}`;
    row.dataset.track = t.key;
    let h;
    if (t.key === 'video') {
      h = VIDEO_TRACK_H;
      drawVideoTrack(row);
    } else {
      const items = trackItems(t.key);
      const lanes = laneLayout(items);
      h = lanes * LANE_H + 4;
      for (const it of items) row.appendChild(itemBar(it, lanes));
      if (!items.length) {
        const hint = document.createElement('div');
        hint.className = 'tl-empty';
        hint.textContent = t.key === 'camera' ? 'No zooms or shots' : `No ${t.label.toLowerCase()} — press + to add one at the playhead`;
        row.appendChild(hint);
      }
    }
    row.style.height = h + 'px';
    tlTracks.appendChild(row);

    const head = document.createElement('div');
    head.className = `tl-head tl-head-${t.key}`;
    head.style.height = h + 'px';
    head.innerHTML = `<span class="tl-head-icon">${t.icon}</span><span class="tl-head-label">${t.label}</span>
      <button class="tl-head-add" title="${t.tip}" aria-label="${t.tip}">+</button>`;
    head.querySelector('.tl-head-add').addEventListener('click', t.add);
    tlHeads.appendChild(head);
  }
  updatePlayhead();
  syncClipTools();
  syncZoomControls();
  document.getElementById('totalTime').textContent = fmtTime(durMs / 1000);
}

function drawRuler(width) {
  tlRuler.innerHTML = '';
  // Major tick spacing: the smallest "nice" step at least ~80 px apart
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find(s => s * pxPerSec >= 80) || 600;
  const minor = step / (step >= 1 && step % 5 === 0 ? 5 : 4);
  const endSec = xToMs(width) / 1000;
  const frag = document.createDocumentFragment();
  for (let t = 0; t <= endSec; t += minor) {
    const isMajor = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    const tick = document.createElement('div');
    tick.className = 'tl-tick' + (isMajor ? ' major' : '');
    tick.style.left = msToX(t * 1000) + 'px';
    if (isMajor) tick.innerHTML = `<span>${fmtRuler(t, step)}</span>`;
    frag.appendChild(tick);
  }
  tlRuler.appendChild(frag);
}

function fmtRuler(sec, step) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const ss = step < 1 ? s.toFixed(step < 0.5 ? 2 : 1) : String(Math.round(s));
  return `${m}:${ss.padStart(step < 1 ? (step < 0.5 ? 5 : 4) : 2, '0')}`;
}

function mediaHue(id) {
  if (id === MAIN_MEDIA) return 212;
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return (h * 7 + 140) % 360;
}

function drawVideoTrack(row) {
  for (const { clip: c, start, end } of clipLayout()) {
    const el = document.createElement('div');
    const sel = c.id === selectedClipId;
    el.className = 'tl-clip' + (sel ? ' active' : '') + (c.speed !== 1 ? ' speed' : '');
    el.dataset.id = c.id;
    el.style.left = msToX(start) + 'px';
    el.style.width = Math.max(4, msToX(end - start)) + 'px';
    el.style.setProperty('--hue', mediaHue(c.mediaId));
    const w = msToX(end - start);
    // Filmstrip
    const strip = document.createElement('div');
    strip.className = 'tl-strip';
    const m = mediaById(c.mediaId);
    const tileW = Math.max(24, Math.round((VIDEO_TRACK_H - 2) * ((m && m.width) || 16) / ((m && m.height) || 9)));
    if (!tlDragging) {
      for (let x = 0, n = 0; x < w && n < 200; x += tileW, n++) {
        const url = thumbAt(c.mediaId, c.in + xToMs(x + tileW / 2) * c.speed);
        if (!url) break;
        const img = document.createElement('img');
        img.src = url;
        img.style.left = x + 'px';
        img.style.width = tileW + 'px';
        img.draggable = false;
        strip.appendChild(img);
      }
    }
    el.appendChild(strip);
    const vol = c.speed !== 1 || c.volume === 0 ? '🔇' : c.volume !== 1 ? `🔊${Math.round(c.volume * 100)}%` : '';
    const label = document.createElement('div');
    label.className = 'tl-clip-label';
    label.innerHTML = `<span class="tl-clip-name">${escapeHtml(mediaName(c.mediaId))}</span>` +
      (c.speed !== 1 ? `<span class="tl-badge">${c.speed}×</span>` : '') +
      (vol ? `<span class="tl-badge">${vol}</span>` : '');
    el.appendChild(label);
    el.title = `${mediaName(c.mediaId)} · ${fmtTime(c.in / 1000)}–${fmtTime(c.out / 1000)} of the file` +
      `${c.speed !== 1 ? ` · ${c.speed}×` : ''}\nDrag to reorder · drag an edge to trim · right-click for options`;
    el.insertAdjacentHTML('beforeend', '<i class="tl-edge l" title="Drag to trim the start"></i><i class="tl-edge r" title="Drag to trim the end"></i>');
    el.addEventListener('pointerdown', e => startClipDrag(e, c));
    el.addEventListener('contextmenu', e => openClipMenu(e, c));
    el.addEventListener('dblclick', () => { selectClip(c.id, false); switchTab('cuts'); });
    row.appendChild(el);
  }
}

function itemBar(it, lanes) {
  const bar = document.createElement('div');
  bar.className = `tl-item tl-item-${it.kind}` + (it.active ? ' active' : '') + (it.disabled ? ' disabled' : '');
  bar.style.left = msToX(it.ps) + 'px';
  bar.style.width = Math.max(6, msToX(it.pe - it.ps)) + 'px';
  bar.style.top = (2 + it.lane * LANE_H) + 'px';
  bar.style.height = (LANE_H - 3) + 'px';
  bar.title = it.label + (it.kind === 'zoom' ? '\nDrag to shift the zoom · edges: zoom-in / zoom-out time · double-click: on/off' : '\nDrag to move · drag an edge to change its length');
  bar.innerHTML = `<span class="tl-item-label">${escapeHtml(it.label)}</span><i class="tl-edge l"></i><i class="tl-edge r"></i>`;
  if (it.kind === 'zoom' && it.at !== null) {
    const dot = document.createElement('b');
    dot.className = 'tl-zoom-dot';
    dot.style.left = (msToX(it.at - it.ps)) + 'px';
    dot.title = 'The click — drag to move it';
    bar.appendChild(dot);
  }
  bar.addEventListener('pointerdown', e => startItemDrag(e, it));
  if (it.kind === 'zoom') {
    bar.addEventListener('dblclick', () => {
      pushHistory();
      it.obj.enabled = !it.obj.enabled;
      projectChanged();
    });
  }
  return bar;
}

// --- Playhead ---

function updatePlayhead() {
  const x = msToX(playheadMs);
  tlPlayhead.style.transform = `translateX(${x}px)`;
  currentTimeEl.textContent = fmtTime(playheadMs / 1000);
  // Keep it in view while playing
  if (isSequencePlaying() && !tlDragging) {
    const left = tlScroll.scrollLeft, w = tlScroll.clientWidth;
    if (x > left + w - 40 || x < left) tlScroll.scrollLeft = Math.max(0, x - w * 0.2);
  }
}

// --- Snapping ---

function snapTargets(exclude) {
  const pts = [0, playheadMs, programDurationMs()];
  for (const l of clipLayout()) pts.push(l.start, l.end);
  for (const key of ['text', 'image', 'sub']) {
    for (const it of trackItems(key)) if (it.obj !== exclude) pts.push(it.ps, it.pe);
  }
  return pts;
}

function snapMs(ms, targets) {
  if (!tlSnap) return { ms, snapped: null };
  let best = null, bestD = TL_SNAP_PX / pxPerMs();
  for (const p of targets) {
    const d = Math.abs(p - ms);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best === null ? { ms, snapped: null } : { ms: best, snapped: best };
}

function showSnap(ms) {
  if (ms === null || ms === undefined) { tlSnapLine.hidden = true; return; }
  tlSnapLine.hidden = false;
  tlSnapLine.style.transform = `translateX(${msToX(ms)}px)`;
}

function pointerMs(e) {
  const r = tlContent.getBoundingClientRect();
  return Math.max(0, xToMs(e.clientX - r.left));
}

// --- Scrubbing (ruler and empty track space) ---

function startScrub(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  let queued = false;
  const go = ev => {
    const ms = Math.min(programDurationMs(), pointerMs(ev));
    playheadMs = ms;
    updatePlayhead();
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; seekTo(playheadMs / 1000); });
  };
  go(e);
  const onUp = () => {
    window.removeEventListener('pointermove', go);
    window.removeEventListener('pointerup', onUp);
  };
  window.addEventListener('pointermove', go);
  window.addEventListener('pointerup', onUp);
}

// --- Dragging items (texts, images, subtitles, shots, zooms) ---

function selectItem(it) {
  if (it.kind === 'text') { switchTab('texts'); selectText(it.obj.id, false); }
  else if (it.kind === 'image') { switchTab('images'); selectImage(it.obj.id, false); }
  else if (it.kind === 'sub') { selectedSubtitleId = it.obj.id; switchTab('subtitles'); renderSubtitlePanel(); }
  else if (it.kind === 'shot') { selectedShotId = it.obj.id; }
  else if (it.kind === 'zoom') { selectedClickIdx = it.index; switchTab('events'); renderClickList(); }
  tlFocus = it.kind;
  renderTimeline();
}

function startItemDrag(e, it) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  const mode = e.target.classList.contains('l') ? 'start'
    : e.target.classList.contains('r') ? 'end'
    : e.target.classList.contains('tl-zoom-dot') ? 'click' : 'move';
  selectItem(it);
  pushHistory();
  const o = it.obj;
  const speed = it.clip ? it.clip.speed : 1;
  const orig = it.kind === 'zoom'
    ? { t: o.t, zoomOffset: o.zoomOffset || 0, zoomInDuration: o.zoomInDuration, zoomOutDuration: o.zoomOutDuration }
    : { start: o.start, end: o.end, mediaId: itemMedia(o) };
  const startX = e.clientX;
  const targets = snapTargets(o);
  let moved = false;
  tlDragging = { kind: it.kind };
  document.body.classList.add('tl-dragging');

  const onMove = (ev) => {
    const dxMs = xToMs(ev.clientX - startX);
    if (!moved && Math.abs(ev.clientX - startX) < 3) return;
    moved = true;
    let previewAt = null; // { mediaId, srcMs }
    if (it.kind === 'zoom') {
      const d = Math.round(dxMs * speed);
      if (mode === 'move') o.zoomOffset = orig.zoomOffset + d;
      else if (mode === 'start') o.zoomInDuration = Math.max(50, orig.zoomInDuration - d);
      else if (mode === 'end') o.zoomOutDuration = Math.max(50, orig.zoomOutDuration + d);
      else o.t = Math.max(0, orig.t + d);
      invalidateCamera();
      previewAt = { mediaId: MAIN_MEDIA, srcMs: mode === 'end' ? zoomTimes(o).end : mode === 'click' ? o.t : zoomTimes(o).peak };
    } else if (mode === 'move') {
      const len = orig.end - orig.start;
      let ps = it.ps + dxMs;
      const a = snapMs(ps, targets), b = snapMs(ps + (it.pe - it.ps), targets);
      if (a.snapped !== null) ps = a.ms;
      else if (b.snapped !== null) ps = b.ms - (it.pe - it.ps);
      showSnap(a.snapped ?? b.snapped);
      const loc = locate(Math.max(0, ps));
      if (!loc) return;
      o.mediaId = loc.mediaId;
      o.start = Math.round(loc.srcMs);
      o.end = o.start + len;
      previewAt = { mediaId: loc.mediaId, srcMs: o.start + Math.min(400, len / 2) };
    } else if (mode === 'start') {
      const s = snapMs(it.ps + dxMs, targets);
      showSnap(s.snapped);
      o.start = Math.round(Math.max(0, Math.min(orig.end - 100, orig.start + (s.ms - it.ps) * speed)));
      previewAt = { mediaId: orig.mediaId, srcMs: o.start };
    } else {
      const s = snapMs(it.pe + dxMs, targets);
      showSnap(s.snapped);
      o.end = Math.round(Math.max(orig.start + 100, orig.end + (s.ms - it.pe) * speed));
      previewAt = { mediaId: orig.mediaId, srcMs: o.end - 1 };
    }
    if (it.kind === 'shot') normalizeShot(o);
    if (it.kind === 'sub') normalizeCue(o);
    drawTimeline();
    if (previewAt && !isSequencePlaying()) seekToSource(previewAt.mediaId, previewAt.srcMs);
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    tlDragging = null;
    document.body.classList.remove('tl-dragging');
    showSnap(null);
    if (!moved) {
      undoStack.pop();
      // A plain click: put the playhead on it
      seekTo((it.kind === 'zoom' && it.at !== null ? it.at : it.ps + Math.min(400, (it.pe - it.ps) / 2)) / 1000);
      renderTimeline();
      return;
    }
    if (it.kind === 'sub') sortSubtitles();
    if (it.kind === 'shot') shots.sort((a, b) => a.start - b.start);
    projectChanged();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

// --- Dragging clips (reorder / trim) ---

function startClipDrag(e, c) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  const mode = e.target.classList.contains('l') ? 'in' : e.target.classList.contains('r') ? 'out' : 'move';
  selectedClipId = c.id;
  tlFocus = 'clip';
  renderClipPanel();
  syncClipTools();
  const startX = e.clientX;
  const downMs = pointerMs(e);
  const orig = { in: c.in, out: c.out };
  const start = clipStartMs(c);
  const durMs = mediaDurationMs(c.mediaId);
  const targets = [playheadMs, ...clipLayout().flatMap(l => (l.clip === c ? [] : [l.start, l.end]))];
  let moved = false;
  let dropIndex = null;
  pushHistory();
  tlDragging = { kind: 'clip' };
  document.body.classList.add('tl-dragging');
  const el = tlTracks.querySelector(`.tl-clip[data-id="${c.id}"]`);

  const onMove = (ev) => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) < 4) return;
    moved = true;
    const dxMs = xToMs(dx);
    if (mode === 'move') {
      // Reorder: the clip follows the pointer; it lands between the clips around it
      if (el) { el.style.transform = `translateX(${dx}px)`; el.classList.add('lifted'); }
      const at = pointerMs(ev);
      const others = clipLayout().filter(l => l.clip !== c);
      dropIndex = others.filter(l => (l.start + l.end) / 2 < at).length;
      // Marker on the boundary (in the current layout) it will land at
      showDropMarker(dropIndex < others.length ? others[dropIndex].start : programDurationMs());
      return;
    }
    if (mode === 'in') {
      const s = snapMs(start + dxMs, targets);
      showSnap(s.snapped);
      c.in = Math.round(Math.max(0, Math.min(orig.out - MIN_CLIP_MS, orig.in + (s.ms - start) * c.speed)));
    } else {
      const endP = start + (orig.out - orig.in) / c.speed;
      const s = snapMs(endP + dxMs, targets);
      showSnap(s.snapped);
      c.out = Math.round(Math.min(durMs, Math.max(orig.in + MIN_CLIP_MS, orig.out + (s.ms - endP) * c.speed)));
    }
    drawTimeline();
    if (!isSequencePlaying()) {
      const el2 = mediaEl(c.mediaId);
      if (el2) {
        el2.currentTime = (mode === 'in' ? c.in : c.out - 1) / 1000;
        el2.addEventListener('seeked', () => drawFrameAt({ mediaId: c.mediaId, srcMs: mode === 'in' ? c.in : c.out - 1, clip: c }, { guides: true }), { once: true });
      }
    }
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    tlDragging = null;
    document.body.classList.remove('tl-dragging');
    showSnap(null);
    hideDropMarker();
    if (el) { el.style.transform = ''; el.classList.remove('lifted'); }
    if (!moved) {
      undoStack.pop();
      seekTo(Math.min(programDurationMs(), downMs) / 1000);
      renderTimeline();
      return;
    }
    if (mode === 'move') {
      undoStack.pop(); // moveClip pushes its own history step
      if (dropIndex !== null) moveClip(c.id, dropIndex);
      else renderTimeline();
      return;
    }
    projectChanged();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

function showDropMarker(ms) {
  tlDropMarker.hidden = false;
  tlDropMarker.style.transform = `translateX(${msToX(ms)}px)`;
}

function hideDropMarker() {
  tlDropMarker.hidden = true;
}

// Program time of the clip boundary nearest to ms (where a drop lands)
function boundaryNear(ms) {
  const i = insertionIndexAt(ms, false);
  const lay = clipLayout();
  return i < lay.length ? lay[i].start : programDurationMs();
}

// --- Clip context menu ---

const clipMenu = document.getElementById('tlMenu');

function openClipMenu(e, c) {
  e.preventDefault();
  selectedClipId = c.id;
  tlFocus = 'clip';
  const atMs = pointerMs(e);
  renderTimeline();
  renderClipPanel();
  const items = [
    ['✂ Split here', () => splitClipAt(atMs)],
    ['✂ Split at playhead (S)', () => splitClipAt(playheadMs)],
    ['⧉ Duplicate (Ctrl+D)', () => duplicateClip(c.id)],
    [c.volume === 0 ? '🔊 Unmute' : '🔇 Mute', () => updateClip(c.id, { volume: c.volume === 0 ? 1 : 0 })],
    null,
    ...SPEED_CHOICES.map(sp => [`${sp === c.speed ? '● ' : ''}Speed ${sp}×`, () => updateClip(c.id, { speed: sp })]),
    null,
    ['⚙ Open in the Clips tab', () => switchTab('cuts')],
    ['🗑 Delete (Del)', () => removeClip(c.id)],
  ];
  clipMenu.innerHTML = '';
  for (const it of items) {
    if (!it) { clipMenu.appendChild(document.createElement('hr')); continue; }
    const b = document.createElement('button');
    b.textContent = it[0];
    b.addEventListener('click', () => {
      closeClipMenu();
      try { it[1](); } catch (err) { flashTimelineHint(err.message); }
    });
    clipMenu.appendChild(b);
  }
  clipMenu.hidden = false;
  const r = clipMenu.getBoundingClientRect();
  clipMenu.style.left = Math.min(e.clientX, window.innerWidth - r.width - 8) + 'px';
  clipMenu.style.top = Math.max(8, Math.min(e.clientY, window.innerHeight - r.height - 8)) + 'px';
  clipMenu.querySelector('button').focus();
}

function closeClipMenu() {
  clipMenu.hidden = true;
}

// --- Toolbar ---

function targetClip() {
  return clipById(selectedClipId) || (locate(playheadMs) || {}).clip || null;
}

function syncClipTools() {
  const c = targetClip();
  const speedEl = document.getElementById('tlSpeed');
  const volEl = document.getElementById('tlVolume');
  speedEl.disabled = volEl.disabled = !c;
  if (!c) return;
  if (![...speedEl.options].some(o => Number(o.value) === c.speed)) {
    speedEl.add(new Option(`${c.speed}×`, c.speed));
  }
  speedEl.value = String(c.speed);
  if (document.activeElement !== volEl) volEl.value = Math.round(c.volume * 100);
  document.getElementById('tlVolumeVal').textContent = c.speed !== 1 ? 'muted' : Math.round(c.volume * 100) + '%';
  document.getElementById('tlUndo').disabled = !undoStack.length;
  document.getElementById('tlRedo').disabled = !redoStack.length;
}

function flashTimelineHint(msg) {
  const el = document.getElementById('tlHint');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(flashTimelineHint.t);
  flashTimelineHint.t = setTimeout(() => el.classList.remove('show'), 3000);
}

function deleteSelection() {
  try {
    if (tlFocus === 'text' && selectedTextId) removeText(selectedTextId);
    else if (tlFocus === 'image' && selectedImageId) removeImage(selectedImageId);
    else if (tlFocus === 'sub' && selectedSubtitleId) { pushHistory(); removeSubtitle(selectedSubtitleId); projectChanged(); }
    else if (tlFocus === 'shot' && selectedShotId) { removeShot(selectedShotId); selectedShotId = null; }
    else if (tlFocus === 'zoom' && selectedClickIdx !== null && clicks[selectedClickIdx]) {
      pushHistory();
      clicks[selectedClickIdx].enabled = false; // events are recorded data: turned off, not deleted
      projectChanged();
    } else {
      const c = targetClip();
      if (c) removeClip(c.id);
    }
  } catch (err) {
    flashTimelineHint(err.message);
  }
}

// Keyboard shortcuts the editor forwards (Space / Ctrl+Z are handled there)
function timelineKeydown(e) {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  const frame = 1000 / 30;
  const run = fn => { e.preventDefault(); try { fn(); } catch (err) { flashTimelineHint(err.message); } };
  if (!mod && key === 's') run(() => splitClipAt(playheadMs));
  else if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) run(deleteSelection);
  else if (mod && key === 'd') run(() => { const c = targetClip(); if (c) duplicateClip(c.id); });
  else if (e.key === 'ArrowLeft') run(() => seekTo(Math.max(0, playheadMs - (e.shiftKey ? 1000 : frame)) / 1000));
  else if (e.key === 'ArrowRight') run(() => seekTo(Math.min(programDurationMs(), playheadMs + (e.shiftKey ? 1000 : frame)) / 1000));
  else if (e.key === 'Home') run(() => seekTo(0));
  else if (e.key === 'End') run(() => seekTo(programDurationMs() / 1000));
  else if (!mod && (e.key === '+' || e.key === '=')) run(() => setZoom(pxPerSec * 1.4));
  else if (!mod && (e.key === '-' || e.key === '_')) run(() => setZoom(pxPerSec / 1.4));
  else if (!mod && key === '0') run(() => { tlFitMode = true; drawTimeline(); });
  else if (e.key === 'Escape') closeClipMenu();
}

function setupTimeline() {
  // Toolbar
  document.getElementById('tlSplit').addEventListener('click', () => {
    try { splitClipAt(playheadMs); } catch (err) { flashTimelineHint(err.message); }
  });
  document.getElementById('tlDelete').addEventListener('click', deleteSelection);
  document.getElementById('tlDuplicate').addEventListener('click', () => {
    const c = targetClip();
    if (c) duplicateClip(c.id);
  });
  const speedEl = document.getElementById('tlSpeed');
  speedEl.innerHTML = SPEED_CHOICES.map(sp => `<option value="${sp}">${sp}×</option>`).join('');
  speedEl.addEventListener('change', () => {
    const c = targetClip();
    if (c) updateClip(c.id, { speed: Number(speedEl.value) });
  });
  const volEl = document.getElementById('tlVolume');
  volEl.addEventListener('pointerdown', pushHistory);
  volEl.addEventListener('keydown', e => { if (e.key.startsWith('Arrow')) pushHistory(); });
  volEl.addEventListener('input', () => {
    const c = targetClip();
    if (!c) return;
    c.volume = Number(volEl.value) / 100;
    document.getElementById('tlVolumeVal').textContent = volEl.value + '%';
    if (playingClip === c) applyClipAudio(c);
  });
  volEl.addEventListener('change', () => projectChanged());
  document.getElementById('tlUndo').addEventListener('click', undo);
  document.getElementById('tlRedo').addEventListener('click', redo);
  document.getElementById('tlZoomIn').addEventListener('click', () => setZoom(pxPerSec * 1.5));
  document.getElementById('tlZoomOut').addEventListener('click', () => setZoom(pxPerSec / 1.5));
  document.getElementById('tlZoom').addEventListener('input', (e) => {
    const k = Number(e.target.value) / 100;
    setZoom(TL_MIN_PX_PER_SEC * Math.pow(TL_MAX_PX_PER_SEC / TL_MIN_PX_PER_SEC, k));
  });
  document.getElementById('tlFit').addEventListener('click', () => {
    tlFitMode = true;
    tlScroll.scrollLeft = 0;
    drawTimeline();
  });
  const snapBtn = document.getElementById('tlSnap');
  snapBtn.addEventListener('click', () => {
    tlSnap = !tlSnap;
    snapBtn.classList.toggle('active', tlSnap);
    snapBtn.setAttribute('aria-pressed', tlSnap);
  });
  document.getElementById('tlHelp').addEventListener('click', () => {
    document.getElementById('tlShortcuts').hidden = !document.getElementById('tlShortcuts').hidden;
  });

  // Scrub on the ruler or on empty track space
  tlRuler.addEventListener('pointerdown', startScrub);
  tlTracks.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tl-clip, .tl-item')) return;
    startScrub(e);
  });

  // Ctrl + wheel zooms around the pointer; the wheel alone scrolls sideways
  tlScroll.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(pxPerSec * (e.deltaY < 0 ? 1.15 : 1 / 1.15), pointerMs(e));
    } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && !e.shiftKey) {
      e.preventDefault();
      tlScroll.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // Drop videos (from the media bin or the desktop) on the timeline
  tlScroll.addEventListener('dragover', (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (!types.includes(MEDIA_DRAG_TYPE) && !types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    showDropMarker(boundaryNear(pointerMs(e)));
  });
  tlScroll.addEventListener('dragleave', (e) => {
    if (!tlScroll.contains(e.relatedTarget)) hideDropMarker();
  });
  tlScroll.addEventListener('drop', (e) => {
    hideDropMarker();
    document.body.classList.remove('dropping', 'dragging-media');
    const id = e.dataTransfer.getData(MEDIA_DRAG_TYPE);
    const files = [...(e.dataTransfer.files || [])].filter(isVideoFile);
    if (!id && !files.length) return;
    e.preventDefault();
    e.stopPropagation();
    const at = boundaryNear(pointerMs(e));
    if (id) {
      try {
        const m = mediaById(id);
        const c = insertClip({ mediaId: id, in: 0, out: m.durationMs, index: insertionIndexAt(at, false) });
        seekTo(clipStartMs(c) / 1000);
      } catch (err) { flashTimelineHint(err.message); }
    } else {
      importMediaFiles(files, { atMs: at });
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!clipMenu.hidden && !clipMenu.contains(e.target)) closeClipMenu();
  });
  new ResizeObserver(() => { if (tlFitMode) renderTimeline(); }).observe(tlScroll);
}
