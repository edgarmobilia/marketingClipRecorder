'use strict';

// --- Claude's editing guidelines ---
// A path on this computer to a .md file (or a folder of .md files) with how
// Claude should edit the user's videos: brand, tone, pacing, do's and don'ts.
// The editor only stores the path (a browser cannot read local files); the
// MCP server reads the files and hands them to Claude with get_project.

const GUIDELINES_KEY = 'mcrGuidelinesPath';

async function getGuidelinesPath() {
  try {
    const r = await chrome.storage.sync.get(GUIDELINES_KEY);
    return r[GUIDELINES_KEY] || '';
  } catch {
    return '';
  }
}

async function setGuidelinesPath(p) {
  const clean = String(p || '').trim().replace(/^"(.*)"$/, '$1');
  await chrome.storage.sync.set({ [GUIDELINES_KEY]: clean });
  syncGuidelinesButton(clean);
  return clean;
}

function syncGuidelinesButton(p) {
  const btn = document.getElementById('guidelinesBtn');
  btn.classList.toggle('active', !!p);
  btn.title = p ? `Claude follows the guidelines in ${p}` : 'Tell Claude where your editing guidelines (.md) are';
}

function setupGuidelines() {
  const btn = document.getElementById('guidelinesBtn');
  const pop = document.getElementById('guidelinesPop');
  const input = document.getElementById('guidelinesPath');
  const status = document.getElementById('guidelinesStatus');
  getGuidelinesPath().then(p => { input.value = p; syncGuidelinesButton(p); });
  btn.addEventListener('click', () => {
    pop.hidden = !pop.hidden;
    if (!pop.hidden) { input.focus(); input.select(); status.textContent = ''; }
  });
  const save = async () => {
    const p = await setGuidelinesPath(input.value);
    input.value = p;
    status.textContent = p ? 'Saved. Claude reads it with get_project.' : 'Cleared.';
  };
  document.getElementById('guidelinesSave').addEventListener('click', save);
  document.getElementById('guidelinesClear').addEventListener('click', () => { input.value = ''; save(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') save();
    if (e.key === 'Escape') pop.hidden = true;
  });
  document.addEventListener('pointerdown', e => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) pop.hidden = true;
  });
}
