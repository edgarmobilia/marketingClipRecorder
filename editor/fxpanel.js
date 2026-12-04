'use strict';

// --- FX tab: effects, transitions and sounds, built-in and made by Claude ---

const fxPanelEl = document.getElementById('fxPanel');
let soundLengthK = 1;

function flashFxHint(msg) {
  const el = document.getElementById('fxHint');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('flash');
  clearTimeout(flashFxHint.t);
  flashFxHint.t = setTimeout(() => el.classList.remove('flash'), 3500);
}

const byClaude = r => (r && r.by ? '<sup class="fx-by" title="Made by Claude">✨</sup>' : '');

// The cut a transition chip acts on: the selected clip if it has a previous
// one, else the cut nearest to the playhead
function transitionTarget() {
  const c = clipById(selectedClipId);
  if (c && clips.indexOf(c) > 0) return c;
  const lay = clipLayout();
  let best = null, bestD = Infinity;
  for (const l of lay.slice(1)) {
    const d = Math.abs(l.start - playheadMs);
    if (d < bestD) { bestD = d; best = l.clip; }
  }
  return best;
}

function renderFxPanel() {
  if (!fxPanelEl) return;
  const sel = effectItems.find(e => e.id === selectedEffectId);
  const effects = Object.entries(effectRegistry);
  const transitions = Object.entries(TRANSITIONS);
  const sounds = Object.entries(soundRegistry());
  const target = transitionTarget();
  const tt = target && target.transition && target.transition.type;
  document.getElementById('fxCount').textContent = effectItems.length;

  fxPanelEl.innerHTML = `
    <div class="panel-section">
      <div class="field-label">Effects — click to add at the playhead (3 s)</div>
      <div class="chips">${effects.map(([k, r]) =>
        `<button class="chip fx-add" data-k="${k}" title="${escapeHtml(r.desc || '')}">${r.icon || '✨'} ${escapeHtml(r.label || k)}${byClaude(r)}</button>`).join('')}</div>
      ${sel ? effectEditorHtml(sel) : '<div class="text-hint">Effects sit on the Effects row of the timeline: drag them, stretch their edges, drag the yellow dots to fade them.</div>'}
    </div>
    <div class="panel-section">
      <div class="field-label">Transitions — ${target ? `into clip ${clips.indexOf(target) + 1} (${escapeHtml(mediaName(target.mediaId))})` : 'add a second clip first'}</div>
      <div class="chips">
        <button class="chip fx-trans ${target && !tt ? 'active' : ''}" data-k="none" ${target ? '' : 'disabled'}>Cut</button>
        ${transitions.map(([k, fx]) =>
          `<button class="chip fx-trans ${tt === k ? 'active' : ''}" data-k="${k}" title="${escapeHtml(fx.desc || '')}" ${target ? '' : 'disabled'}>${fx.icon} ${escapeHtml(fx.label)}${byClaude(fx.spec)}</button>`).join('')}
      </div>
    </div>
    <div class="panel-section">
      <div class="field-label">Sounds — click to make one and put it at the playhead</div>
      <div class="chips">${sounds.map(([k, r]) =>
        `<button class="chip fx-sound" data-k="${k}" title="${escapeHtml(r.desc || '')} (${(r.duration * soundLengthK).toFixed(2)} s)">🔊 ${escapeHtml(r.label || k)}${byClaude(r)}</button>`).join('')}</div>
      <div class="setting-row">
        <label for="fxSoundLen">Length</label>
        <input type="range" id="fxSoundLen" min="0.5" max="2" step="0.1" value="${soundLengthK}">
        <span class="setting-val">${soundLengthK.toFixed(1)}×</span>
      </div>
    </div>
    <div class="panel-section">
      <div class="text-hint" id="fxHint">Need something else? Ask Claude: “create a glitch transition”, “a warm film look”,
        “a soft whoosh for the cuts” — what it makes shows up here with ✨ and stays for your next videos.</div>
    </div>`;

  fxPanelEl.querySelectorAll('.fx-add').forEach(b => b.addEventListener('click', () => {
    try {
      const start = Math.min(playheadMs, Math.max(0, programDurationMs() - 500));
      addEffectItem({ effect: b.dataset.k, start, end: Math.min(programDurationMs(), start + 3000) });
    } catch (err) { flashFxHint(err.message); }
  }));
  fxPanelEl.querySelectorAll('.fx-trans').forEach(b => b.addEventListener('click', () => {
    try {
      const c = transitionTarget();
      if (c) setTransition(c.id, b.dataset.k === 'none' ? null : b.dataset.k, (c.transition && c.transition.duration) || TRANSITION_DEFAULT_MS);
    } catch (err) { flashFxHint(err.message); }
  }));
  fxPanelEl.querySelectorAll('.fx-sound').forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const { media } = await createSound({ preset: b.dataset.k, scaleDuration: soundLengthK });
      addAudioClip({ mediaId: media.id, start: playheadMs, out: media.durationMs });
      flashFxHint(`Added “${media.name}” at ${fmtTime(playheadMs / 1000)} on the audio track.`);
    } catch (err) { flashFxHint(err.message); }
    b.disabled = false;
  }));
  const len = document.getElementById('fxSoundLen');
  len.addEventListener('input', () => { soundLengthK = Number(len.value); len.nextElementSibling.textContent = soundLengthK.toFixed(1) + '×'; });
  len.addEventListener('change', renderFxPanel);
  if (sel) bindEffectEditor(sel);
}

function effectEditorHtml(e) {
  const r = effectRegistry[e.effect] || {};
  const params = { ...(r.params || {}), ...e.params };
  return `
    <div class="fx-editor">
      <div class="event-title">${r.icon || '✨'} ${escapeHtml(r.label || e.effect)} · ${fmtTime(e.start / 1000)} – ${fmtTime(e.end / 1000)}</div>
      <div class="field-label">Intensity <span class="fx-int-val">${Math.round(e.intensity * 100)}%</span></div>
      <input type="range" class="fx-int" min="0" max="200" step="5" value="${Math.round(e.intensity * 100)}" aria-label="Intensity">
      <div class="field-label">Fade in <span class="fx-fin-val">${(e.fadeIn / 1000).toFixed(1)} s</span> · out <span class="fx-fout-val">${(e.fadeOut / 1000).toFixed(1)} s</span></div>
      <div class="text-row">
        <input type="range" class="fx-fin" min="0" max="3000" step="100" value="${e.fadeIn}" aria-label="Fade in">
        <input type="range" class="fx-fout" min="0" max="3000" step="100" value="${e.fadeOut}" aria-label="Fade out">
      </div>
      ${Object.entries(params).map(([p, v]) => `
        <div class="text-row"><label>${escapeHtml(p)}</label><input type="number" class="fx-param" data-p="${escapeHtml(p)}" step="any" value="${v}"></div>`).join('')}
      <div class="text-actions">
        <span class="text-hint">${escapeHtml(r.desc || '')}</span>
        <button class="btn btn-sm btn-danger fx-del">Delete</button>
      </div>
    </div>`;
}

function bindEffectEditor(e) {
  const $ = s => fxPanelEl.querySelector(s);
  const live = (sel, key, scale, label, fmt) => {
    const input = $(sel);
    input.addEventListener('pointerdown', pushHistory);
    input.addEventListener('input', () => {
      e[key] = Number(input.value) * scale;
      normalizeEffectItem(e);
      $(label).textContent = fmt(e[key]);
      rerender();
      renderTimeline();
    });
    input.addEventListener('change', () => projectChanged());
  };
  live('.fx-int', 'intensity', 0.01, '.fx-int-val', v => Math.round(v * 100) + '%');
  live('.fx-fin', 'fadeIn', 1, '.fx-fin-val', v => (v / 1000).toFixed(1) + ' s');
  live('.fx-fout', 'fadeOut', 1, '.fx-fout-val', v => (v / 1000).toFixed(1) + ' s');
  fxPanelEl.querySelectorAll('.fx-param').forEach(inp => inp.addEventListener('change', () => {
    try { updateEffectItem(e.id, { params: { [inp.dataset.p]: Number(inp.value) } }); } catch (err) { flashFxHint(err.message); }
  }));
  $('.fx-del').addEventListener('click', () => removeEffectItem(e.id));
}
