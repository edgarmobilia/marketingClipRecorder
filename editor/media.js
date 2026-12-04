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

// Imports files into the bin; atMs: also put them on the timeline there
async function importMediaFiles(files, { atMs = null } = {}) {
  const videos = files.filter(isVideoFile);
  if (!videos.length) { flashMediaHint('Only video files can go in the media bin.'); return []; }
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
  if (added.length && atMs !== null) {
    pushHistory();
    let i = insertionIndexAt(atMs, true);
    for (const m of added) {
      const c = makeClip({ mediaId: m.id, in: 0, out: m.durationMs });
      clips.splice(i++, 0, c);
      selectedClipId = c.id;
    }
    projectChanged();
  }
  if (added.length) {
    flashMediaHint(atMs !== null
      ? `Added ${added.length} video${added.length > 1 ? 's' : ''} to the timeline.`
      : `Imported ${added.length} video${added.length > 1 ? 's' : ''}. Drag to the timeline or press + to add.`);
  }
  return added;
}

function addMediaToTimeline(id, where) {
  try {
    const m = mediaById(id);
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
    const used = clips.filter(c => c.mediaId === m.id).length;
    const card = document.createElement('div');
    card.className = 'media-card';
    card.draggable = true;
    card.title = 'Drag onto the video track of the timeline';
    const thumb = thumbAt(m.id, Math.min(1000, (m.durationMs || 0) / 2));
    card.innerHTML = `
      <div class="media-thumb">${thumb ? `<img src="${thumb}" alt="">` : '<span>🎞</span>'}
        <span class="media-dur">${fmtTime((m.durationMs || 0) / 1000)}</span></div>
      <div class="media-info">
        <div class="media-name">${escapeHtml(m.name)}</div>
        <div class="media-sub">${m.width || '?'}×${m.height || '?'}${m.hasAudio === false ? ' · no sound' : ''}${used ? ` · <b>${used} on timeline</b>` : ''}</div>
        <div class="media-actions">
          <button class="chip m-end" title="Add at the end of the timeline">+ End</button>
          <button class="chip m-here" title="Insert at the playhead (splits the clip there)">+ At playhead</button>
          ${m.id !== MAIN_MEDIA && !used ? '<button class="chip m-remove" title="Remove from the bin">Remove</button>' : ''}
        </div>
      </div>`;
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(MEDIA_DRAG_TYPE, m.id);
      e.dataTransfer.effectAllowed = 'copy';
      document.body.classList.add('dragging-media');
    });
    card.addEventListener('dragend', () => document.body.classList.remove('dragging-media'));
    card.querySelector('.m-end').addEventListener('click', () => addMediaToTimeline(m.id, 'end'));
    card.querySelector('.m-here').addEventListener('click', () => addMediaToTimeline(m.id, 'playhead'));
    const rm = card.querySelector('.m-remove');
    if (rm) rm.addEventListener('click', () => {
      try { removeMedia(m.id); } catch (err) { flashMediaHint(err.message); }
    });
    mediaListEl.appendChild(card);
  }
}
