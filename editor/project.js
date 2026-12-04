'use strict';

// --- Project files (.mcrproj) ---
// The edit as a file of its own, to close and pick up later, keep several
// versions or hand it to someone else: every change (clips, cuts, texts,
// zooms, subtitles, sounds, effects…) PLUS the footage it needs (the
// recording, imported videos and sounds, pictures), so it opens anywhere.
// It is not a video: export renders that.
//
// Layout: "MCRPROJ1" · uint32 LE header length · header JSON · file bytes.
// header.files: [{ key, offset, size, type, meta? }] → offsets into the bytes
// after the header; key is the IndexedDB key the file goes back to.
//
// The editor also keeps autosaving the working copy in IndexedDB as before;
// the project file is the copy the user names and owns.

const PROJECT_EXT = 'mcrproj';
const PROJECT_MAGIC = 'MCRPROJ1';
const PROJECT_FORMAT = 'mcr-project';
const PROJECT_VERSION = 1;

let projectFile = null;      // { name, handle? } — where this edit was last saved / opened from
let projectBaseline = null;  // snapshot JSON at that moment (to tell unsaved changes); null = changed

// --- Writing ---

async function buildProjectBundle() {
  const session = await chrome.storage.session.get([
    'mcrEditorClicks', 'mcrEditorMoves', 'mcrEditorMimeType', 'mcrEditorExt', 'mcrEditorSourceName',
  ]);
  const files = [], parts = [];
  let offset = 0;
  const add = (key, blob, meta) => {
    files.push({ key, offset, size: blob.size, type: blob.type || '', ...(meta && { meta }) });
    parts.push(blob);
    offset += blob.size;
  };
  const main = videoBlob || await idbGet('last');
  if (!main) throw new Error('There is no video to save');
  add('last', main);
  for (const m of mediaList) {
    if (m.id === MAIN_MEDIA) continue;
    const b = mediaBlobs.get(m.id) || await idbGet(`media:${m.id}`).catch(() => null);
    if (b) add(`media:${m.id}`, b);
  }
  for (const id of new Set(images.map(im => im.asset))) {
    const a = imageAssets.get(id) || await idbGet(`img:${id}`).catch(() => null);
    if (a && a.blob) add(`img:${id}`, a.blob, { name: a.name, width: a.width, height: a.height });
  }
  const project = snapshot();
  const header = {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, savedAt: new Date().toISOString(),
    session: {
      clicks: session.mcrEditorClicks || [], moves: session.mcrEditorMoves || [],
      mimeType: session.mcrEditorMimeType || mimeType, ext: session.mcrEditorExt || ext,
      sourceName: session.mcrEditorSourceName || sourceName || '',
    },
    project, files,
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const pre = new Uint8Array(12);
  pre.set(new TextEncoder().encode(PROJECT_MAGIC));
  new DataView(pre.buffer).setUint32(8, json.length, true);
  return { blob: new Blob([pre, json, ...parts], { type: 'application/octet-stream' }), project };
}

function suggestedProjectName() {
  if (projectFile && projectFile.name) return projectFile.name;
  const base = (sourceName || '').replace(/\.[^.]+$/, '').trim() || `clip-${new Date().toISOString().slice(0, 10)}`;
  return `${base}.${PROJECT_EXT}`;
}

async function writableHandle(handle) {
  try {
    const opts = { mode: 'readwrite' };
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    return (await handle.requestPermission(opts)) === 'granted';
  } catch {
    return false;
  }
}

async function writeToHandle(handle, blob) {
  const w = await handle.createWritable();
  await w.write(blob);
  await w.close();
}

// Ctrl+S: back to the same file when there is one; saveAs (Ctrl+Shift+S) asks again.
// Returns { name } or null when the user cancelled
async function saveProjectFile({ saveAs = false } = {}) {
  if (!editorReady) throw new Error('Open a video first');
  setProjectStatus('Saving…');
  try {
    const { blob, project } = await buildProjectBundle();
    let handle = !saveAs && projectFile && projectFile.handle;
    if (handle && !(await writableHandle(handle))) handle = null;
    if (!handle && typeof window.showSaveFilePicker === 'function') {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: suggestedProjectName(),
          types: [{ description: 'Clip editor project', accept: { 'application/octet-stream': [`.${PROJECT_EXT}`] } }],
        });
      } catch (err) {
        if (err && err.name === 'AbortError') { syncProjectStatus(); return null; }
        handle = null; // no file pickers here: download instead
      }
    }
    let name;
    if (handle) {
      await writeToHandle(handle, blob);
      name = handle.name;
    } else {
      name = suggestedProjectName();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    await rememberProjectFile({ name, handle: handle || null }, project);
    return { name, size_mb: Math.round(blob.size / 1e5) / 10 };
  } catch (err) {
    syncProjectStatus();
    throw err;
  }
}

async function rememberProjectFile(file, project) {
  projectFile = { ...file, dirty: false };
  projectBaseline = JSON.stringify(project ?? snapshot());
  await storeProjectFile();
  syncProjectStatus();
}

// The handle is kept when the browser can store it (Chrome, Electron)
async function storeProjectFile() {
  const { name, handle, dirty, reopened } = projectFile || {};
  if (!projectFile) return idbPut('projectFile', null).catch(() => {});
  try { await idbPut('projectFile', { name, handle: handle || null, dirty: !!dirty, reopened: !!reopened }); } catch {
    await idbPut('projectFile', { name, dirty: !!dirty, reopened: !!reopened }).catch(() => {});
  }
}

// --- Reading ---

async function readProjectBundle(blob) {
  const pre = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (new TextDecoder().decode(pre.subarray(0, 8)) !== PROJECT_MAGIC) throw new Error('That file is not a clip editor project (.mcrproj)');
  const len = new DataView(pre.buffer).getUint32(8, true);
  const head = JSON.parse(new TextDecoder().decode(await blob.slice(12, 12 + len).arrayBuffer()));
  if (head.format !== PROJECT_FORMAT) throw new Error('That file is not a clip editor project (.mcrproj)');
  if (head.version > PROJECT_VERSION) throw new Error('This project was saved by a newer version of the editor; update it first');
  const base = 12 + len;
  const fileBlob = f => {
    if (base + f.offset + f.size > blob.size) throw new Error('The project file is incomplete (was it fully copied?)');
    return new Blob([blob.slice(base + f.offset, base + f.offset + f.size)], { type: f.type });
  };
  return { head, fileBlob };
}

// Replaces the current edit with the project and reloads the editor.
// handle: the file it came from, so Ctrl+S saves back into it
async function openProjectBlob(blob, name = '', { handle = null, reloadDelayMs = 0 } = {}) {
  const { head, fileBlob } = await readProjectBundle(blob);
  if (!head.files.some(f => f.key === 'last')) throw new Error('The project has no video in it');
  // Check every file is there before touching the current edit
  const blobs = head.files.map(f => [f, fileBlob(f)]);
  await clearImageAssets().catch(console.error);
  await clearMediaAssets().catch(console.error);
  for (const [f, b] of blobs) {
    if (f.key === 'last' || f.key.startsWith('media:')) await idbPut(f.key, b);
    else if (f.key.startsWith('img:')) await idbPut(f.key, { blob: b, ...f.meta });
  }
  await idbPut('project', head.project);
  const s = head.session || {};
  await chrome.storage.session.set({
    mcrEditorClicks: s.clicks || [], mcrEditorMoves: s.moves || [],
    mcrEditorMimeType: s.mimeType || 'video/mp4', mcrEditorExt: s.ext || 'mp4',
    mcrEditorSourceName: s.sourceName || '', mcrEditorFresh: false,
  });
  await chrome.storage.session.remove('mcrEditorAutoExport');
  projectFile = { name: name || 'project.' + PROJECT_EXT, handle, reopened: true, dirty: false };
  await storeProjectFile();
  const file = projectFile;
  setTimeout(() => location.reload(), reloadDelayMs);
  return { opened: file.name, saved_at: head.savedAt, files: head.files.length };
}

function isProjectFile(f) {
  return !!f && new RegExp(`\\.${PROJECT_EXT}$`, 'i').test(f.name || '');
}

async function pickAndOpenProject(file, handle = null) {
  if (!file) return;
  if (hasUnsavedChanges() && !confirm('Open this project? The changes since the last save of the current edit will be lost.')) return;
  try {
    setProjectStatus('Opening…');
    await openProjectBlob(file, file.name, { handle });
  } catch (err) {
    syncProjectStatus();
    alert(err.message);
  }
}

// --- State shown next to the button ---

function hasUnsavedChanges() {
  if (!editorReady) return false;
  if (!projectFile) return !!hasEdits();
  return projectBaseline === null || JSON.stringify(snapshot()) !== projectBaseline;
}

function setProjectStatus(text, title = '') {
  const el = document.getElementById('projectStatus');
  if (!el) return;
  el.textContent = text;
  el.title = title;
}

function syncProjectStatus() {
  const dirty = hasUnsavedChanges();
  // Remembered across reloads of the editor
  if (projectFile && editorReady && !!projectFile.dirty !== dirty) {
    projectFile.dirty = dirty;
    storeProjectFile();
  }
  document.getElementById('saveProjectBtn').classList.toggle('dirty', dirty);
  if (!projectFile) {
    setProjectStatus(dirty ? 'Not saved' : '', dirty ? 'The edit is kept in this browser, but not in a project file yet (Ctrl+S)' : '');
  } else {
    setProjectStatus(projectFile.name + (dirty ? ' •' : ''), dirty ? 'Unsaved changes (Ctrl+S)' : 'All changes saved in this project file');
  }
}

let projectStatusTimer = null;
function scheduleProjectStatus() {
  clearTimeout(projectStatusTimer);
  projectStatusTimer = setTimeout(syncProjectStatus, 500);
}

// After the editor has loaded: a project that was just opened is "saved" as it is now
function projectBaselineNow() {
  if (projectFile) {
    // Just opened, or saved and not changed since: that is the saved state
    projectBaseline = projectFile.reopened || !projectFile.dirty ? JSON.stringify(snapshot()) : null;
    projectFile.reopened = false;
    storeProjectFile();
  }
  syncProjectStatus();
}

async function loadProjectFileInfo(fresh) {
  if (fresh) {
    await idbPut('projectFile', null).catch(() => {});
    projectFile = null;
    return;
  }
  projectFile = await idbGet('projectFile').catch(() => null) || null;
}

function setupProjectFile() {
  const run = fn => async () => {
    try { await fn(); } catch (err) { alert(err.message); }
  };
  document.getElementById('saveProjectBtn').addEventListener('click', run(() => saveProjectFile()));
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      run(() => saveProjectFile({ saveAs: e.shiftKey }))();
    }
  }, true);
  syncProjectStatus();
}
