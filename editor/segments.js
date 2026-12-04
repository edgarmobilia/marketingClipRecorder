'use strict';

// --- Clips panel: cuts, speed and volume ---
// Cuts and speed-ups are edits of the clips on the video track (sequence.js):
// cutting a stretch removes it from a clip, speeding it up gives it its own
// clip with a faster speed. This file holds the side panel, idle detection
// and the helpers the export / bridge use to map times.

const SPEED_CHOICES = [0.25, 0.5, 1, 1.5, 2, 4, 8, 16];
const DEFAULT_SEGMENT_MS = 3000;

const segmentListEl = document.getElementById('segmentList');
const segmentCountEl = document.getElementById('segmentCount');
const finalTimeEl = document.getElementById('finalTime');

function speedLabel(speed) {
  return speed === 0 ? 'Cut' : `${speed}×`;
}

// --- Time mapping (the recording's source time ↔ the final video) ---

function outputDurationMs() {
  return programDurationMs();
}

function toOutputMs(srcMs) {
  return toProgramMsNear(MAIN_MEDIA, srcMs);
}

function fromOutputMs(outMs) {
  const loc = locate(outMs);
  return loc ? loc.srcMs : 0;
}

// Stretches of the recording that are not on the timeline (cut), as
// [{ start, end }] in source ms — what Claude sees as "cuts"
function cutRanges(mediaId = MAIN_MEDIA) {
  const dur = mediaDurationMs(mediaId);
  const kept = clips.filter(c => c.mediaId === mediaId).map(c => [c.in, c.out]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let pos = 0;
  for (const [s, e] of kept) {
    if (s > pos + 1) out.push({ start: pos, end: s });
    pos = Math.max(pos, e);
  }
  if (mediaId === MAIN_MEDIA && pos < dur - 1) out.push({ start: pos, end: dur });
  return out;
}

// --- Idle detection ---
// Stretches with no clicks/typing and an (almost) still cursor are usually
// waiting time: loading, rendering, thinking. Margins keep a little context.

function findIdleRanges({ minMs = 4000, marginMs = 600 } = {}) {
  const durMs = (sourceVideo.duration || 0) * 1000;
  const busy = [];
  for (const c of clicks) busy.push([c.t - 800, c.t + 1200]);
  // Cursor travel above ~1 % of the frame counts as activity
  for (let i = 1; i < moves.length; i++) {
    const a = moves[i - 1], b = moves[i];
    if (Math.hypot(b.nx - a.nx, b.ny - a.ny) > 0.01) busy.push([a.t - 300, b.t + 300]);
  }
  busy.sort((p, q) => p[0] - q[0]);

  const ranges = [];
  let cursor = 0;
  for (const [s, e] of busy) {
    if (s > cursor) ranges.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < durMs) ranges.push([cursor, durMs]);

  // Only stretches that still play at normal speed on the timeline
  const plainAt = (s, e) => clips.some(c => c.mediaId === MAIN_MEDIA && c.speed === 1 && s >= c.in && e <= c.out);
  return ranges
    .map(([s, e]) => [Math.max(0, s + marginMs), Math.min(durMs, e - marginMs)])
    .filter(([s, e]) => e - s >= minMs)
    .filter(([s, e]) => plainAt(s, e))
    .map(([s, e]) => ({ start: Math.round(s), end: Math.round(e) }));
}

// Small "⏩ 8×" badge drawn into the frame while a big speed-up plays
function drawSpeedBadge(c, view) {
  // Slow motion and gentle speed changes are stylistic choices, not skips
  if (!frameClip || frameClip.speed < 2) return;
  const { W, U } = view;
  const fs = U * 0.03;
  c.save();
  c.font = `700 ${fs}px ${FONT_STACK}`;
  c.textBaseline = 'middle';
  const label = `⏩ ${frameClip.speed}×`;
  const w = c.measureText(label).width + fs * 1.2, h = fs * 1.8;
  const x = W - w - fs, y = fs;
  c.fillStyle = 'rgba(0,0,0,0.6)';
  roundRect(c, x, y, w, h, h / 2);
  c.fill();
  c.fillStyle = '#fff';
  c.fillText(label, x + fs * 0.6, y + h / 2);
  c.restore();
}

// --- Clips panel ---

function setupClipPanel() {
  document.getElementById('splitHereBtn').addEventListener('click', () => guardClip(() => splitClipAt(playheadMs)));
  document.getElementById('cutHereBtn').addEventListener('click', () => guardClip(() => {
    const now = playheadAnchor();
    applySourceRange(now.mediaId, now.srcMs, Math.min(mediaDurationMs(now.mediaId), now.srcMs + DEFAULT_SEGMENT_MS), 0);
    flashSegmentsHint('Cut 3 s at the playhead. Ctrl+Z to undo.');
  }));
  document.getElementById('speedHereBtn').addEventListener('click', () => guardClip(() => {
    const now = playheadAnchor();
    const [c] = applySourceRange(now.mediaId, now.srcMs, Math.min(mediaDurationMs(now.mediaId), now.srcMs + DEFAULT_SEGMENT_MS), 4);
    if (c) selectedClipId = c.id;
    projectChanged();
  }));
  document.getElementById('autoIdleBtn').addEventListener('click', () => {
    const found = findIdleRanges();
    if (!found.length) { flashSegmentsHint('No idle stretches found (≥ 4 s without clicks or cursor movement).'); return; }
    pushHistory();
    for (const r of found) {
      try { applySourceRange(MAIN_MEDIA, r.start, r.end, 8, { history: false }); } catch { /* range no longer on the timeline */ }
    }
    projectChanged();
    flashSegmentsHint(`Sped up ${found.length} idle stretch${found.length > 1 ? 'es' : ''} 8×.`);
  });
}

function guardClip(fn) {
  try {
    fn();
    switchTab('cuts');
  } catch (err) {
    flashSegmentsHint(err.message);
  }
}

function flashSegmentsHint(msg) {
  const el = document.getElementById('segmentsHint');
  el.textContent = msg;
  el.classList.add('flash');
  clearTimeout(flashSegmentsHint.t);
  flashSegmentsHint.t = setTimeout(() => el.classList.remove('flash'), 3000);
}

function selectClip(id, seek = true) {
  selectedClipId = id;
  const c = clipById(id);
  if (c && seek) {
    const start = clipStartMs(c);
    if (playheadMs < start || playheadMs >= start + clipLen(c)) seekTo(start / 1000);
  }
  renderClipPanel();
  renderTimeline();
}

function renderSegmentList() {
  renderClipPanel();
}

function renderSegmentMarkers() {
  renderTimeline();
}

function renderClipPanel() {
  segmentCountEl.textContent = clips.length;
  const out = programDurationMs() / 1000;
  const changed = clips.length > 1 || (clips[0] && (clips[0].speed !== 1 || clips[0].in > 0 || clips[0].out < mediaDurationMs(clips[0].mediaId) - 1));
  finalTimeEl.textContent = '';
  document.getElementById('segmentsSummary').textContent = changed
    ? `Final video: ${fmtTime(out)} · ${clips.length} clip${clips.length > 1 ? 's' : ''}`
    : 'Split the video into clips to cut, reorder, speed up or change the volume of each part.';

  segmentListEl.innerHTML = '';
  const lay = clipLayout();
  for (const { clip: c, index, start, end } of lay) {
    const selected = c.id === selectedClipId;
    const item = document.createElement('div');
    item.className = 'event-row' + (selected ? ' active' : '');
    const icon = c.speed > 1 ? '⏩' : c.speed < 1 ? '🐢' : '🎞';
    const vol = c.speed !== 1 ? 'muted (speed)' : c.volume === 0 ? 'muted' : `vol ${Math.round(c.volume * 100)}%`;
    item.innerHTML = `
      <div class="event-head">
        <span class="event-icon">${icon}</span>
        <div class="event-main">
          <div class="event-title">${index + 1}. ${escapeHtml(mediaName(c.mediaId))}${c.speed !== 1 ? ` · ${c.speed}×` : ''}</div>
          <div class="event-sub">${fmtTime(start / 1000)} – ${fmtTime(end / 1000)} on the timeline · ${vol}</div>
        </div>
      </div>
      ${selected ? `
      <div class="event-body">
        <div class="field-label">Speed</div>
        <div class="chips">${SPEED_CHOICES.map(sp =>
          `<button class="chip clip-speed ${sp === c.speed ? 'active' : ''}" data-v="${sp}">${speedLabel(sp)}</button>`).join('')}</div>
        <div class="field-label">Volume <span class="clip-vol-val">${Math.round(c.volume * 100)}%</span></div>
        <div class="text-row">
          <input type="range" class="clip-volume" min="0" max="200" step="5" value="${Math.round(c.volume * 100)}" aria-label="Clip volume">
          <button class="chip clip-mute ${c.volume === 0 ? 'active' : ''}" title="Mute this clip">${c.volume === 0 ? '🔇' : '🔊'}</button>
        </div>
        ${c.speed !== 1 ? '<div class="text-hint">Sped-up and slowed-down clips play without sound.</div>' : ''}
        ${index > 0 ? `
        <div class="field-label">Transition from the previous clip</div>
        <div class="chips">
          <button class="chip clip-trans ${!c.transition ? 'active' : ''}" data-v="none">Cut</button>
          ${Object.entries(TRANSITIONS).map(([k, fx]) =>
            `<button class="chip clip-trans ${c.transition && c.transition.type === k ? 'active' : ''}" data-v="${k}" title="${escapeHtml(fx.desc)}">${fx.icon} ${fx.label}</button>`).join('')}
        </div>
        ${c.transition ? `
        <div class="field-label">Length <span class="clip-trans-val">${(c.transition.duration / 1000).toFixed(1)} s</span></div>
        <input type="range" class="clip-trans-dur" min="100" max="2000" step="100" value="${c.transition.duration}" aria-label="Transition length">` : ''}` : ''}
        <div class="text-row">
          <label>From</label><input type="number" class="clip-in" step="0.1" min="0" value="${(c.in / 1000).toFixed(2)}">
          <label>to</label><input type="number" class="clip-out" step="0.1" min="0" value="${(c.out / 1000).toFixed(2)}">
          <label>s of the file</label>
        </div>
        <div class="text-actions">
          <button class="btn btn-sm clip-dup" title="Ctrl+D">Duplicate</button>
          <button class="btn btn-sm btn-danger clip-delete" title="Delete">Delete</button>
        </div>
      </div>` : ''}
    `;
    item.querySelector('.event-head').addEventListener('click', () => selectClip(selected ? null : c.id, !selected));
    if (selected) {
      const guard = fn => { try { fn(); } catch (err) { flashSegmentsHint(err.message); renderClipPanel(); } };
      item.querySelectorAll('.clip-speed').forEach(b => b.addEventListener('click', () =>
        guard(() => updateClip(c.id, { speed: Number(b.dataset.v) }))));
      const vol = item.querySelector('.clip-volume');
      vol.addEventListener('pointerdown', pushHistory);
      vol.addEventListener('input', () => {
        c.volume = Number(vol.value) / 100;
        item.querySelector('.clip-vol-val').textContent = vol.value + '%';
        if (isSequencePlaying() && playingClip === c) applyClipAudio(c);
      });
      vol.addEventListener('change', () => projectChanged());
      item.querySelector('.clip-mute').addEventListener('click', () =>
        guard(() => updateClip(c.id, { volume: c.volume === 0 ? 1 : 0 })));
      item.querySelectorAll('.clip-trans').forEach(b => b.addEventListener('click', () =>
        guard(() => setTransition(c.id, b.dataset.v === 'none' ? null : b.dataset.v))));
      const td = item.querySelector('.clip-trans-dur');
      if (td) {
        td.addEventListener('pointerdown', pushHistory);
        td.addEventListener('input', () => {
          c.transition = normalizeTransition({ ...c.transition, duration: Number(td.value) });
          item.querySelector('.clip-trans-val').textContent = (c.transition.duration / 1000).toFixed(1) + ' s';
          renderTimeline();
        });
        td.addEventListener('change', () => projectChanged());
      }
      item.querySelector('.clip-in').addEventListener('change', e => guard(() => updateClip(c.id, { in: parseFloat(e.target.value) * 1000 })));
      item.querySelector('.clip-out').addEventListener('change', e => guard(() => updateClip(c.id, { out: parseFloat(e.target.value) * 1000 })));
      item.querySelector('.clip-dup').addEventListener('click', () => guard(() => duplicateClip(c.id)));
      item.querySelector('.clip-delete').addEventListener('click', () => guard(() => removeClip(c.id)));
    }
    segmentListEl.appendChild(item);
  }
}
