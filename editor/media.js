'use strict';

// --- Media bin panel ---
// Every video of the project: the recording plus any imported files. Add one
// to the timeline with its buttons, or drag its card onto the video track.

const MEDIA_DRAG_TYPE = 'application/x-mcr-media';

const mediaListEl = document.getElementById('mediaList');
const mediaCountEl = document.getElementById('mediaCount');
const mediaInput = document.getElementById('mediaInput');

function setupMediaPanel() {
  document.getElementById('mediaImportBtn').addEventListener('click', () => mediaInput.click());
  mediaInput.addEventListener('change', () => {
    const files = [...mediaInput.files];
    mediaInput.value = '';
    importMediaFiles(files);
  });
}

function flashMediaHint(msg) {
  const el = document.getElementById('mediaHint');
  el.textContent = msg;
  el.classList.add('flash');
  clearTimeout(flashMediaHint.t);
  flashMediaHint.t = setTimeout(() => el.classList.remove('flash'), 3500);
}

// Imports files into the bin; atMs: also put videos on the timeline at that
// clip boundary, soundAtMs: and sounds on the audio track at that time
async function importMediaFiles(files, { atMs = null, soundAtMs = null } = {}) {
  const videos = files.filter(isMediaFile);
  if (!videos.length) { flashMediaHint('Only video and sound files can go in the media bin.'); return []; }
  switchTab('media');
  const added = [];
  for (const f of videos) {
    flashMediaHint(`Importing ${f.name}…`);
    try {
      added.push(await importMedia(f, f.name));
    } catch (err) {
      flashMediaHint(err.message);
    }
  }
  const addedVideos = added.filter(m => !isAudioMedia(m));
  const addedSounds = added.filter(isAudioMedia);
  if (addedVideos.length && atMs !== null) {
    pushHistory();
    let i = insertionIndexAt(atMs, true);
    for (const m of addedVideos) {
      const c = makeClip({ mediaId: m.id, in: 0, out: m.durationMs });
      clips.splice(i++, 0, c);
      selectedClipId = c.id;
    }
    projectChanged();
  }
  if (addedSounds.length && (soundAtMs !== null || atMs !== null)) {
    let t = soundAtMs ?? atMs;
    for (const m of addedSounds) {
      addAudioClip({ mediaId: m.id, start: t, out: m.durationMs });
      t += m.durationMs;
    }
  }
  if (added.length) {
    const n = `${added.length} file${added.length > 1 ? 's' : ''}`;
    flashMediaHint(atMs !== null || soundAtMs !== null
      ? `Added ${n} to the timeline.`
      : `Imported ${n}. Drag to the timeline or press + to add.`);
  }
  return added;
}

function addMediaToTimeline(id, where) {
  try {
    const m = mediaById(id);
    if (isAudioMedia(m) || where === 'sound') {
      addAudioClip({ mediaId: id, start: where === 'start' ? 0 : playheadMs, out: m.durationMs });
      return;
    }
    const c = insertClip({
      mediaId: id, in: 0, out: m.durationMs,
      ...(where === 'playhead' ? { atMs: playheadMs } : {}),
    });
    seekTo(clipStartMs(c) / 1000);
  } catch (err) {
    flashMediaHint(err.message);
  }
}

function renderMediaPanel() {
  mediaCountEl.textContent = mediaList.length;
  mediaListEl.innerHTML = '';
  for (const m of mediaList) {
    const used = clips.filter(c => c.mediaId === m.id).length + audioClips.filter(a => a.mediaId === m.id).length;
    const sound = isAudioMedia(m);
    const card = document.createElement('div');
    card.className = 'media-card';
    card.draggable = true;
    card.title = sound ? 'Drag onto the audio track of the timeline' : 'Drag onto the video track of the timeline';
    const thumb = sound ? null : thumbAt(m.id, Math.min(1000, (m.durationMs || 0) / 2));
    card.innerHTML = `
      <div class="media-thumb ${sound ? 'sound' : ''}">${thumb ? `<img src="${thumb}" alt="">` : `<span>${sound ? '🎵' : '🎞'}</span>`}
        <span class="media-dur">${fmtTime((m.durationMs || 0) / 1000)}</span></div>
      <div class="media-info">
        <div class="media-name">${escapeHtml(m.name)}</div>
        <div class="media-sub">${sound ? 'Sound' : `${m.width || '?'}×${m.height || '?'}${m.hasAudio === false ? ' · no sound' : ''}`}${used ? ` · <b>${used} on timeline</b>` : ''}</div>
        <div class="media-actions">
          ${sound ? `
          <button class="chip m-here" title="Put the sound on the audio track at the playhead">+ At playhead</button>
          <button class="chip m-start" title="Put the sound at the start of the video (music bed)">+ From start</button>` : `
          <button class="chip m-end" title="Add at the end of the timeline">+ End</button>
          <button class="chip m-here" title="Insert at the playhead (splits the clip there)">+ At playhead</button>`}
          ${m.id !== MAIN_MEDIA && !used ? '<button class="chip m-remove" title="Remove from the bin">Remove</button>' : ''}
        </div>
      </div>`;
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(MEDIA_DRAG_TYPE, m.id);
      e.dataTransfer.effectAllowed = 'copy';
      document.body.classList.add('dragging-media');
      if (sound) document.body.classList.add('dragging-audio');
    });
    card.addEventListener('dragend', () => document.body.classList.remove('dragging-media', 'dragging-audio'));
    card.querySelector('.m-end')?.addEventListener('click', () => addMediaToTimeline(m.id, 'end'));
    card.querySelector('.m-start')?.addEventListener('click', () => addMediaToTimeline(m.id, 'start'));
    card.querySelector('.m-here').addEventListener('click', () => addMediaToTimeline(m.id, 'playhead'));
    const rm = card.querySelector('.m-remove');
    if (rm) rm.addEventListener('click', () => {
      try { removeMedia(m.id); } catch (err) { flashMediaHint(err.message); }
    });
    mediaListEl.appendChild(card);
  }
}
