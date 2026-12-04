'use strict';

// --- Visual FX recipes: custom transitions and effects ---
// A recipe is JSON: a list of layers drawn in order, each with numbers that
// may be expressions (fxlang.js). The same layer engine draws:
//   - transitions: sources "a" (outgoing clip) and "b" (incoming); vars k
//     (eased progress 0→1), p (linear progress), W, H
//   - effects (on the Effects track, over a time range of the final video):
//     source "frame" (what the video shows); vars t (seconds into the effect),
//     d (its length), u = t/d, k (intensity × fade envelope), n (frame number),
//     W, H, plus the recipe's own params
//
// layer: {
//   src: 'a' | 'b' | 'frame' | 'color' | 'gradient' | 'rect' | 'vignette' | 'grain' | 'scanlines' | 'rgbsplit' | 'pixelate',
//   x, y (px offset), scale, sx, sy, rotate (deg), ax, ay (anchor 0–1, default 0.5), opacity,
//   blend: normal | multiply | screen | overlay | soft-light | hard-light | lighten | darken | color-dodge | difference | add,
//   filter: { blur (px), brightness, contrast, saturate, grayscale, sepia, hue (deg), invert },
//   mask: { shape: circle | rect | wipe | diamond | bars, cx, cy, r, x, y, w, h, angle, progress, count, invert },
//   color, colors: [c0, c1, …] (gradient), type: linear | radial, angle, cx, cy, r,
//   left, top, w, h (rect, fractions of the frame),
//   amount (vignette / grain / rgbsplit px), size (pixelate px), spacing (scanlines px)
// }

const FX_BLENDS = {
  normal: 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay', 'soft-light': 'soft-light',
  'hard-light': 'hard-light', lighten: 'lighten', darken: 'darken', 'color-dodge': 'color-dodge',
  difference: 'difference', add: 'lighter',
};
const FX_SOURCES = ['a', 'b', 'frame', 'color', 'gradient', 'rect', 'vignette', 'grain', 'scanlines', 'rgbsplit', 'pixelate'];
const FX_MASKS = ['circle', 'rect', 'wipe', 'diamond', 'bars'];

const fxTmp = document.createElement('canvas');
const fxTmp2 = document.createElement('canvas');

function fxSized(cv, W, H) {
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  return cv.getContext('2d');
}

let grainTile = null;
function grainPattern(c) {
  if (!grainTile) {
    grainTile = document.createElement('canvas');
    grainTile.width = grainTile.height = 256;
    const g = grainTile.getContext('2d');
    const img = g.createImageData(256, 256);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
  }
  return c.createPattern(grainTile, 'repeat');
}

function fxFilterString(f, vars) {
  if (!f) return 'none';
  const parts = [];
  const add = (key, fn, unit = '') => { if (f[key] !== undefined) parts.push(`${fn}(${fxEval(f[key], vars)}${unit})`); };
  add('blur', 'blur', 'px');
  add('brightness', 'brightness');
  add('contrast', 'contrast');
  add('saturate', 'saturate');
  add('grayscale', 'grayscale');
  add('sepia', 'sepia');
  add('hue', 'hue-rotate', 'deg');
  add('invert', 'invert');
  return parts.length ? parts.join(' ') : 'none';
}

function fxMaskPath(c, m, vars, W, H) {
  const ev = (x, d) => fxEval(x, vars, d);
  c.beginPath();
  if (m.invert) c.rect(0, 0, W, H);
  const shape = m.shape || 'circle';
  if (shape === 'circle') {
    // r is a fraction of the frame diagonal's half: 1 covers the whole frame from the centre
    const r = Math.max(0, ev(m.r, 0.5)) * Math.hypot(W, H) / 2;
    c.moveTo(ev(m.cx, 0.5) * W + r, ev(m.cy, 0.5) * H);
    c.arc(ev(m.cx, 0.5) * W, ev(m.cy, 0.5) * H, r, 0, Math.PI * 2, !!m.invert);
  } else if (shape === 'rect') {
    const x = ev(m.x, 0) * W, y = ev(m.y, 0) * H, w = ev(m.w, 1) * W, h = ev(m.h, 1) * H;
    if (m.invert) { c.moveTo(x, y); c.lineTo(x, y + h); c.lineTo(x + w, y + h); c.lineTo(x + w, y); c.closePath(); }
    else c.rect(x, y, w, h);
  } else if (shape === 'diamond') {
    const cx = ev(m.cx, 0.5) * W, cy = ev(m.cy, 0.5) * H, r = Math.max(0, ev(m.r, 0.5)) * (W + H);
    c.moveTo(cx, cy - r); c.lineTo(cx + r, cy); c.lineTo(cx, cy + r); c.lineTo(cx - r, cy); c.closePath();
  } else if (shape === 'wipe') {
    // Half-plane that sweeps across the frame at `angle` (deg) as progress goes 0 → 1
    const a = ev(m.angle, 0) * Math.PI / 180, pr = ev(m.progress, 0.5);
    const dx = Math.cos(a), dy = Math.sin(a);
    const span = Math.abs(dx) * W + Math.abs(dy) * H;
    const d = -span / 2 + pr * span;
    const cx = W / 2 + dx * d, cy = H / 2 + dy * d;
    const L = W + H;
    const px = -dy, py = dx; // along the edge
    c.moveTo(cx + px * L, cy + py * L);
    c.lineTo(cx - px * L, cy - py * L);
    c.lineTo(cx - px * L - dx * L * 2, cy - py * L - dy * L * 2);
    c.lineTo(cx + px * L - dx * L * 2, cy + py * L - dy * L * 2);
    c.closePath();
  } else if (shape === 'bars') {
    // Venetian blinds: count bars, each open by progress
    const n = Math.max(1, Math.round(ev(m.count, 8))), pr = Math.min(1, Math.max(0, ev(m.progress, 0.5)));
    const vertical = (ev(m.angle, 0) % 180) !== 0;
    for (let i = 0; i < n; i++) {
      if (vertical) c.rect(0, (i / n) * H, W, (H / n) * pr);
      else c.rect((i / n) * W, 0, (W / n) * pr, H);
    }
  }
  c.clip(m.invert ? 'evenodd' : 'nonzero');
}

function fxDrawLayer(c, L, sources, vars, W, H) {
  const ev = (x, d) => fxEval(x, vars, d);
  const opacity = ev(L.opacity, 1);
  if (opacity <= 0) return;
  c.save();
  c.globalAlpha = Math.min(1, opacity);
  c.globalCompositeOperation = FX_BLENDS[L.blend] || 'source-over';
  if (L.mask) fxMaskPath(c, L.mask, vars, W, H);
  c.filter = fxFilterString(L.filter, vars);
  // Transform about the anchor
  const ax = ev(L.ax, 0.5) * W, ay = ev(L.ay, 0.5) * H;
  const s = ev(L.scale, 1);
  c.translate(ax + ev(L.x, 0), ay + ev(L.y, 0));
  c.rotate(ev(L.rotate, 0) * Math.PI / 180);
  c.scale(s * ev(L.sx, 1), s * ev(L.sy, 1));
  c.translate(-ax, -ay);

  const src = L.src || 'frame';
  if (src === 'a' || src === 'b' || src === 'frame') {
    const img = sources[src] || sources.frame || sources.a;
    if (img) c.drawImage(img, 0, 0, W, H);
  } else if (src === 'color') {
    c.fillStyle = L.color || '#000';
    c.fillRect(-W, -H, W * 3, H * 3);
  } else if (src === 'rect') {
    c.fillStyle = L.color || '#000';
    c.fillRect(ev(L.left, 0) * W, ev(L.top, 0) * H, ev(L.w, 1) * W, ev(L.h, 0.1) * H);
  } else if (src === 'gradient') {
    const colors = Array.isArray(L.colors) && L.colors.length ? L.colors : ['rgba(255,255,255,0.6)', 'rgba(255,255,255,0)'];
    let g;
    if (L.type === 'radial') {
      const r = Math.max(1, ev(L.r, 0.7) * Math.hypot(W, H) / 2);
      g = c.createRadialGradient(ev(L.cx, 0.5) * W, ev(L.cy, 0.5) * H, 0, ev(L.cx, 0.5) * W, ev(L.cy, 0.5) * H, r);
    } else {
      const a = ev(L.angle, 90) * Math.PI / 180;
      const dx = Math.cos(a) * W / 2, dy = Math.sin(a) * H / 2;
      g = c.createLinearGradient(W / 2 - dx, H / 2 - dy, W / 2 + dx, H / 2 + dy);
    }
    colors.forEach((col, i) => { try { g.addColorStop(i / Math.max(1, colors.length - 1), col); } catch { /* bad colour */ } });
    c.fillStyle = g;
    c.fillRect(-W, -H, W * 3, H * 3);
  } else if (src === 'vignette') {
    const amt = Math.min(1, Math.max(0, ev(L.amount, 0.5)));
    const g = c.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.hypot(W, H) / 2);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, `rgba(0,0,0,${amt})`);
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
  } else if (src === 'grain') {
    c.globalAlpha = Math.min(1, opacity * ev(L.amount, 0.1));
    c.globalCompositeOperation = FX_BLENDS[L.blend] || 'overlay';
    const pat = grainPattern(c);
    const ox = Math.floor(FX_FUNCS.rand(vars.n || 0) * 256), oy = Math.floor(FX_FUNCS.rand((vars.n || 0) + 7) * 256);
    c.translate(-ox, -oy);
    c.fillStyle = pat;
    c.fillRect(0, 0, W + 256, H + 256);
  } else if (src === 'scanlines') {
    const sp = Math.max(2, ev(L.spacing, 4));
    c.fillStyle = L.color || 'rgba(0,0,0,0.35)';
    for (let y = 0; y < H; y += sp) c.fillRect(0, y, W, sp / 2);
  } else if (src === 'rgbsplit') {
    // Red / green / blue channels drawn apart (chromatic aberration, glitch)
    const img = sources.frame || sources.a;
    const amt = ev(L.amount, 6), a = ev(L.angle, 0) * Math.PI / 180;
    const dx = Math.cos(a) * amt, dy = Math.sin(a) * amt;
    const t = fxSized(fxTmp, W, H), acc = fxSized(fxTmp2, W, H);
    acc.globalCompositeOperation = 'source-over';
    acc.fillStyle = '#000';
    acc.fillRect(0, 0, W, H);
    for (const [col, ox, oy] of [['#f00', dx, dy], ['#0f0', 0, 0], ['#00f', -dx, -dy]]) {
      t.globalCompositeOperation = 'source-over';
      t.clearRect(0, 0, W, H);
      t.drawImage(img, ox, oy, W, H);
      t.globalCompositeOperation = 'multiply';
      t.fillStyle = col;
      t.fillRect(0, 0, W, H);
      acc.globalCompositeOperation = 'lighter';
      acc.drawImage(fxTmp, 0, 0);
    }
    c.drawImage(fxTmp2, 0, 0);
  } else if (src === 'pixelate') {
    const img = sources.frame || sources.a;
    const size = Math.max(1, ev(L.size, 12));
    const w = Math.max(1, Math.round(W / size)), h = Math.max(1, Math.round(H / size));
    const t = fxSized(fxTmp, w, h);
    t.imageSmoothingEnabled = true;
    t.clearRect(0, 0, w, h);
    t.drawImage(img, 0, 0, w, h);
    c.imageSmoothingEnabled = false;
    c.drawImage(fxTmp, 0, 0, w, h, 0, 0, W, H);
    c.imageSmoothingEnabled = true;
  }
  c.restore();
}

function fxDrawLayers(c, layers, sources, vars, W, H) {
  for (const L of layers || []) fxDrawLayer(c, L, sources, vars, W, H);
}

// --- Recipe validation (shared by transitions and effects) ---

function validateLayers(layers, allowed) {
  if (!Array.isArray(layers) || !layers.length) throw new Error('layers must be a non-empty array');
  if (layers.length > 12) throw new Error('At most 12 layers');
  layers.forEach((L, i) => {
    if (!L || typeof L !== 'object') throw new Error(`layers[${i}] must be an object`);
    const src = L.src || 'frame';
    if (!allowed.includes(src)) throw new Error(`layers[${i}].src "${src}" — use one of ${allowed.join(', ')}`);
    if (L.blend && !FX_BLENDS[L.blend]) throw new Error(`layers[${i}].blend — use one of ${Object.keys(FX_BLENDS).join(', ')}`);
    if (L.mask && !FX_MASKS.includes(L.mask.shape || 'circle')) throw new Error(`layers[${i}].mask.shape — use one of ${FX_MASKS.join(', ')}`);
  });
  fxValidate(layers, 'layers');
}

const fxSlug = s => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

// --- Custom transitions ---

function makeRecipeTransition(spec) {
  return {
    label: spec.label, icon: spec.icon || '✨', desc: spec.desc || 'Custom transition', custom: true, spec,
    draw(c, a, b, k, W, H) {
      fxDrawLayers(c, spec.layers, { a, b }, { k, p: k, W, H }, W, H);
    },
  };
}

// --- Effects ---
// effect recipe: { label, desc, icon, mix: 'alpha' | 'none', params: { name: default }, layers }
//   mix 'alpha' (default): the result is blended with the untouched frame by k
//   (intensity × fades), so the recipe never needs to use k; 'none': the recipe
//   uses k itself (motion effects like shake, which would ghost if blended)

const BUILTIN_EFFECTS = {
  bw: { label: 'Black & white', icon: '◑', desc: 'Monochrome', layers: [{ src: 'frame', filter: { grayscale: 1, contrast: 1.08 } }] },
  warm: { label: 'Warm', icon: '☀', desc: 'Warm, friendly grade', layers: [{ src: 'frame', filter: { sepia: 0.22, saturate: 1.15, hue: -6, brightness: 1.03 } }] },
  cool: { label: 'Cool', icon: '❄', desc: 'Cool, techy grade', layers: [{ src: 'frame', filter: { saturate: 0.9, hue: 10, brightness: 1.02 } }, { src: 'color', color: '#2a6cff', opacity: 0.08, blend: 'soft-light' }] },
  punch: { label: 'Contrast punch', icon: '◆', desc: 'More contrast and colour', layers: [{ src: 'frame', filter: { contrast: 1.22, saturate: 1.25 } }] },
  vignette: { label: 'Vignette', icon: '◎', desc: 'Darker edges, draws the eye to the centre', layers: [{ src: 'vignette', amount: 0.6 }] },
  grain: { label: 'Film grain', icon: '░', desc: 'Subtle film texture', layers: [{ src: 'grain', amount: 0.14 }] },
  focus: { label: 'Soft focus', icon: '◌', desc: 'Blurs the video (behind a title)', layers: [{ src: 'frame', filter: { blur: 8, brightness: 0.85 }, scale: 1.04 }] },
  shake: {
    label: 'Camera shake', icon: '≈', desc: 'Hand-held shake — impact, energy', mix: 'none', params: { amount: 1 },
    layers: [{ src: 'frame', scale: '1 + 0.03*k*amount', x: 'noise(t*16)*W*0.012*k*amount', y: 'noise(t*16+40)*H*0.012*k*amount', rotate: 'noise(t*8+80)*0.5*k*amount' }],
  },
  glitch: {
    label: 'Glitch', icon: '▚', desc: 'Digital glitch bursts', mix: 'none',
    layers: [
      { src: 'frame', x: 'step(0.8, rand(floor(t*14)))*(rand(floor(t*14)+3)-0.5)*W*0.04*k' },
      { src: 'rgbsplit', amount: 'k*W*0.004*(1 + 4*step(0.75, rand(floor(t*14)+9)))', opacity: 'k' },
      { src: 'scanlines', spacing: 4, opacity: '0.18*k' },
    ],
  },
  pulse: { label: 'Zoom pulse', icon: '⊙', desc: 'A beat-like zoom bump every second', mix: 'none', params: { bpm: 60 },
    layers: [{ src: 'frame', scale: '1 + 0.05*k*pow(max(0, 1 - ((t*bpm/60) % 1)*4), 2)' }] },
  leak: { label: 'Light leak', icon: '✺', desc: 'Warm light drifting across the frame',
    layers: [{ src: 'gradient', type: 'radial', cx: '0.1 + 0.8*u', cy: '0.25 + 0.1*sin(t)', r: 0.9, colors: ['rgba(255,150,70,0.6)', 'rgba(255,60,120,0.25)', 'rgba(0,0,0,0)'], blend: 'screen' }] },
  flash: { label: 'Flash', icon: '⚡', desc: 'White flash that fades out — a reveal', mix: 'none',
    layers: [{ src: 'color', color: '#fff', opacity: 'k*max(0, 1 - t/min(0.5, d))' }] },
  cinema: { label: 'Cinema bars', icon: '▬', desc: 'Letterbox bars slide in',
    layers: [{ src: 'rect', color: '#000', top: 0, h: '0.11*k' }, { src: 'rect', color: '#000', top: '1 - 0.11*k', h: 0.12 }], mix: 'none' },
  pixelate: { label: 'Pixelate', icon: '▦', desc: 'Hides details (emails, data)', params: { size: 18 }, layers: [{ src: 'pixelate', size: 'size' }] },
};

// Built-in transitions written as recipes (more next to the hand-coded ones)
const RECIPE_TRANSITIONS = {
  iris: { label: 'Iris', icon: '◉', desc: 'The next shot opens from a circle in the centre',
    layers: [{ src: 'a' }, { src: 'b', mask: { shape: 'circle', r: 'k*1.05' } }] },
  spin: { label: 'Spin', icon: '↻', desc: 'Quick spin and zoom — playful, social',
    layers: [{ src: 'a', rotate: 'k*90', scale: '1 + k', opacity: '1 - k' }, { src: 'b', rotate: '(k-1)*90', scale: '2 - k', opacity: 'k' }] },
  blinds: { label: 'Blinds', icon: '☰', desc: 'Venetian blinds reveal',
    layers: [{ src: 'a' }, { src: 'b', mask: { shape: 'bars', count: 10, progress: 'k' } }] },
};

let effectRegistry = {};     // key → recipe (built-ins + library + project)
let customFx = { transitions: {}, effects: {} }; // recipes this project uses (saved with it)
let fxLibrary = { transitions: {}, effects: {}, sounds: {} }; // all recipes ever created here

function registerRecipes() {
  effectRegistry = { ...BUILTIN_EFFECTS, ...fxLibrary.effects, ...customFx.effects };
  for (const [k, spec] of Object.entries({ ...RECIPE_TRANSITIONS, ...fxLibrary.transitions, ...customFx.transitions })) {
    if (TRANSITIONS[k] && !TRANSITIONS[k].spec) continue; // never replace a hand-coded one
    TRANSITIONS[k] = makeRecipeTransition(spec);
  }
}

async function loadFxLibrary() {
  try {
    const lib = await idbGet('fxLibrary');
    if (lib) fxLibrary = { transitions: {}, effects: {}, sounds: {}, ...lib };
  } catch (err) { console.warn('[MCR fx] library', err); }
  registerRecipes();
}

function saveFxLibrary() {
  idbPut('fxLibrary', fxLibrary).catch(console.error);
}

function defineTransition(name, spec) {
  const key = fxSlug(name);
  if (!key) throw new Error('Give the transition a name');
  if (TRANSITIONS[key] && !TRANSITIONS[key].spec) throw new Error(`"${key}" is a built-in transition; choose another name`);
  validateLayers(spec.layers, ['a', 'b', 'color', 'gradient', 'rect', 'vignette', 'grain', 'scanlines']);
  const recipe = { label: spec.label || name, icon: spec.icon || '✨', desc: spec.desc || '', layers: spec.layers, by: spec.by || 'claude' };
  pushHistory();
  customFx.transitions[key] = recipe;
  fxLibrary.transitions[key] = recipe;
  saveFxLibrary();
  registerRecipes();
  projectChanged();
  return key;
}

function defineEffect(name, spec) {
  const key = fxSlug(name);
  if (!key) throw new Error('Give the effect a name');
  if (BUILTIN_EFFECTS[key]) throw new Error(`"${key}" is a built-in effect; choose another name`);
  validateLayers(spec.layers, ['frame', 'color', 'gradient', 'rect', 'vignette', 'grain', 'scanlines', 'rgbsplit', 'pixelate']);
  const params = {};
  for (const [p, v] of Object.entries(spec.params || {})) {
    if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(p) || ['t', 'd', 'u', 'k', 'n', 'W', 'H'].includes(p)) throw new Error(`Bad param name "${p}"`);
    params[p] = Number(v) || 0;
  }
  const recipe = { label: spec.label || name, icon: spec.icon || '✨', desc: spec.desc || '', mix: spec.mix === 'none' ? 'none' : 'alpha', params, layers: spec.layers, by: spec.by || 'claude' };
  pushHistory();
  customFx.effects[key] = recipe;
  fxLibrary.effects[key] = recipe;
  saveFxLibrary();
  registerRecipes();
  projectChanged();
  return key;
}

function deleteRecipe(kind, key) {
  const lib = fxLibrary[kind];
  if (!lib || !lib[key]) throw new Error(`No custom ${kind.slice(0, -1)} "${key}"`);
  if (kind === 'effects' && effectItems.some(e => e.effect === key)) throw new Error('That effect is on the timeline; remove it there first');
  if (kind === 'transitions' && clips.some(c => c.transition && c.transition.type === key)) throw new Error('That transition is used between clips; change those first');
  delete lib[key];
  if (customFx[kind]) delete customFx[kind][key];
  if (kind === 'transitions' && TRANSITIONS[key] && TRANSITIONS[key].spec) delete TRANSITIONS[key];
  saveFxLibrary();
  registerRecipes();
  projectChanged();
}

// Recipes in use travel with the project (so it opens anywhere)
function syncProjectFx() {
  for (const c of clips) {
    const t = c.transition && c.transition.type;
    if (t && fxLibrary.transitions[t]) customFx.transitions[t] = fxLibrary.transitions[t];
  }
  for (const e of effectItems) if (fxLibrary.effects[e.effect]) customFx.effects[e.effect] = fxLibrary.effects[e.effect];
}

// --- Effects track ---
// effectItem: { id, effect, start, end (program ms), intensity 0–2, fadeIn, fadeOut (ms), params }

let effectItems = [];
let nextEffectId = 1;
let selectedEffectId = null;

function normalizeEffectItem(e) {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  e.start = Math.max(0, Math.round(num(e.start, 0)));
  e.end = Math.max(e.start + 100, Math.round(num(e.end, e.start + 3000)));
  e.intensity = Math.round(Math.min(2, Math.max(0, num(e.intensity, 1))) * 100) / 100;
  const half = (e.end - e.start) / 2;
  e.fadeIn = Math.round(Math.min(half, Math.max(0, num(e.fadeIn, 0))));
  e.fadeOut = Math.round(Math.min(half, Math.max(0, num(e.fadeOut, 0))));
  e.params = e.params && typeof e.params === 'object' ? Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, num(v, 0)])) : {};
  return e;
}

function addEffectItem(p) {
  if (!effectRegistry[p.effect]) throw new Error(`Unknown effect "${p.effect}"; use ${Object.keys(effectRegistry).join(', ')}`);
  const e = normalizeEffectItem({ id: `e${nextEffectId++}`, effect: p.effect, start: p.start ?? playheadMs,
    end: p.end ?? (p.start ?? playheadMs) + 3000, intensity: p.intensity ?? 1, fadeIn: p.fadeIn ?? 300, fadeOut: p.fadeOut ?? 300, params: p.params });
  pushHistory();
  effectItems.push(e);
  selectedEffectId = e.id;
  if (typeof tlFocus !== 'undefined') tlFocus = 'effect';
  projectChanged();
  return e;
}

function updateEffectItem(id, patch) {
  const e = effectItems.find(x => x.id === id);
  if (!e) throw new Error(`No effect with id "${id}"`);
  if (patch.effect !== undefined && !effectRegistry[patch.effect]) throw new Error(`Unknown effect "${patch.effect}"`);
  pushHistory();
  Object.assign(e, stripUndefined(patch), { id });
  if (patch.params) e.params = { ...e.params, ...patch.params };
  normalizeEffectItem(e);
  projectChanged();
  return e;
}

function removeEffectItem(id) {
  const i = effectItems.findIndex(x => x.id === id);
  if (i < 0) throw new Error(`No effect with id "${id}"`);
  pushHistory();
  effectItems.splice(i, 1);
  if (selectedEffectId === id) selectedEffectId = null;
  projectChanged();
}

function effectEnvelope(e, pMs) {
  let k = e.intensity;
  const a = pMs - e.start, b = e.end - pMs;
  if (e.fadeIn > 0 && a < e.fadeIn) k *= a / e.fadeIn;
  if (e.fadeOut > 0 && b < e.fadeOut) k *= b / e.fadeOut;
  return Math.max(0, k);
}

const fxFrameBuf = document.createElement('canvas');
const fxOutBuf = document.createElement('canvas');

// Applies one recipe to whatever is on the canvas now
function applyRecipe(recipe, vars, W, H) {
  const fb = fxSized(fxFrameBuf, W, H);
  fb.globalCompositeOperation = 'source-over';
  fb.clearRect(0, 0, W, H);
  fb.drawImage(previewCanvas, 0, 0);
  const replaces = recipe.layers.some(L => ['frame', 'rgbsplit', 'pixelate'].includes(L.src || 'frame'));
  const ob = fxSized(fxOutBuf, W, H);
  ob.save();
  ob.globalCompositeOperation = 'source-over';
  ob.clearRect(0, 0, W, H);
  if (replaces) { ob.fillStyle = '#000'; ob.fillRect(0, 0, W, H); } else ob.drawImage(fxFrameBuf, 0, 0);
  fxDrawLayers(ob, recipe.layers, { frame: fxFrameBuf }, vars, W, H);
  ob.restore();
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = recipe.mix === 'none' ? 1 : Math.min(1, vars.k);
  ctx.drawImage(fxOutBuf, 0, 0);
  ctx.restore();
}

// Called after a frame of the final video is drawn (preview and export)
function applyEffects(pMs) {
  if (!effectItems.length) return;
  const W = previewCanvas.width, H = previewCanvas.height;
  for (const e of effectItems) {
    if (pMs < e.start || pMs >= e.end) continue;
    const recipe = effectRegistry[e.effect];
    if (!recipe) continue;
    const k = effectEnvelope(e, pMs);
    if (k <= 0.001) continue;
    const t = (pMs - e.start) / 1000, d = (e.end - e.start) / 1000;
    const vars = { ...recipe.params, ...e.params, t, d, u: t / d, k, n: Math.round(pMs / (1000 / 60)), W, H };
    try { applyRecipe(recipe, vars, W, H); } catch (err) { console.warn('[MCR fx]', e.effect, err); }
  }
}

// --- Persistence ---

function fxSnapshot() {
  syncProjectFx();
  return { effectItems, nextEffectId, customFx };
}

function applyFxSnapshot(snap) {
  effectItems = (snap.effectItems || []).map(normalizeEffectItem);
  nextEffectId = Math.max(nextEffectId, snap.nextEffectId || effectItems.length + 1);
  if (selectedEffectId && !effectItems.some(e => e.id === selectedEffectId)) selectedEffectId = null;
  customFx = { transitions: {}, effects: {}, ...(snap.customFx || {}) };
  // Recipes a project brings along become part of the library here too
  for (const kind of ['transitions', 'effects']) {
    for (const [k, v] of Object.entries(customFx[kind])) if (!fxLibrary[kind][k]) fxLibrary[kind][k] = v;
  }
  registerRecipes();
}
