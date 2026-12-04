'use strict';

// --- Transitions between clips ---
// A transition belongs to the clip it leads INTO and overlaps the end of the
// previous clip by its duration (sequence.js clipLayout). While it runs both
// clips are rendered in full (camera, texts, subtitles…) into two buffers and
// composited here. k goes 0 → 1 over the transition (already eased).
//
// Every look is a function of (ctx, a, b, k, W, H) over two canvases — the
// registry is data, so more can be added without touching the renderer.

const TRANSITION_MIN_MS = 100;
const TRANSITION_MAX_MS = 3000;
const TRANSITION_DEFAULT_MS = 500;

const TRANSITIONS = {
  fade: {
    label: 'Cross-fade', icon: '◐', desc: 'One shot dissolves into the next — the safe default',
    draw(c, a, b, k) {
      c.drawImage(a, 0, 0);
      c.globalAlpha = k;
      c.drawImage(b, 0, 0);
    },
  },
  'dip-black': {
    label: 'Dip to black', icon: '●', desc: 'Fades out to black and back in — a pause, a change of topic',
    draw(c, a, b, k, W, H) {
      c.drawImage(k < 0.5 ? a : b, 0, 0);
      c.globalAlpha = k < 0.5 ? k * 2 : (1 - k) * 2;
      c.fillStyle = '#000';
      c.fillRect(0, 0, W, H);
    },
  },
  'dip-white': {
    label: 'Flash', icon: '○', desc: 'A quick flash to white — energetic, a reveal',
    draw(c, a, b, k, W, H) {
      c.drawImage(k < 0.5 ? a : b, 0, 0);
      c.globalAlpha = k < 0.5 ? k * 2 : (1 - k) * 2;
      c.fillStyle = '#fff';
      c.fillRect(0, 0, W, H);
    },
  },
  'slide-left': {
    label: 'Push left', icon: '⇠', desc: 'The next shot pushes the current one out to the left — next step',
    draw(c, a, b, k, W) {
      c.drawImage(a, -k * W, 0);
      c.drawImage(b, (1 - k) * W, 0);
    },
  },
  'slide-right': {
    label: 'Push right', icon: '⇢', desc: 'Pushes to the right — going back',
    draw(c, a, b, k, W) {
      c.drawImage(a, k * W, 0);
      c.drawImage(b, -(1 - k) * W, 0);
    },
  },
  'slide-up': {
    label: 'Push up', icon: '⇡', desc: 'Pushes upwards — vertical / social formats',
    draw(c, a, b, k, W, H) {
      c.drawImage(a, 0, -k * H);
      c.drawImage(b, 0, (1 - k) * H);
    },
  },
  wipe: {
    label: 'Wipe', icon: '▧', desc: 'A soft edge sweeps across and reveals the next shot',
    draw(c, a, b, k, W, H) {
      c.drawImage(a, 0, 0);
      const edge = W * 0.08;
      const x = -edge + k * (W + edge * 2);
      c.save();
      c.beginPath();
      c.rect(0, 0, Math.max(0, x - edge / 2), H);
      c.clip();
      c.drawImage(b, 0, 0);
      c.restore();
      // Feathered edge
      const g = c.createLinearGradient(x - edge / 2, 0, x + edge / 2, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      c.save();
      c.beginPath();
      c.rect(x - edge / 2, 0, edge, H);
      c.clip();
      c.drawImage(b, 0, 0);
      c.globalCompositeOperation = 'destination-out';
      c.fillStyle = g;
      c.fillRect(x - edge / 2, 0, edge, H);
      c.restore();
    },
  },
  zoom: {
    label: 'Zoom through', icon: '⊕', desc: 'Punches into the current shot and lands on the next — dynamic',
    draw(c, a, b, k, W, H) {
      const za = 1 + k * 0.35, zb = 0.85 + k * 0.15;
      c.globalAlpha = 1;
      c.drawImage(a, (W - W * za) / 2, (H - H * za) / 2, W * za, H * za);
      c.globalAlpha = k;
      c.drawImage(b, (W - W * zb) / 2, (H - H * zb) / 2, W * zb, H * zb);
    },
  },
  blur: {
    label: 'Blur', icon: '≋', desc: 'Defocuses into the next shot — soft, dreamy',
    draw(c, a, b, k, W) {
      const r = Math.round(W * 0.02 * Math.sin(Math.PI * k));
      c.filter = r > 0 ? `blur(${r}px)` : 'none';
      c.drawImage(a, 0, 0);
      c.globalAlpha = k;
      c.drawImage(b, 0, 0);
      c.filter = 'none';
    },
  },
};

function normalizeTransition(t) {
  if (!t || !t.type || t.type === 'none' || !TRANSITIONS[t.type]) return null;
  const d = Number(t.duration);
  return {
    type: t.type,
    duration: Math.round(Math.min(TRANSITION_MAX_MS, Math.max(TRANSITION_MIN_MS, Number.isFinite(d) ? d : TRANSITION_DEFAULT_MS))),
  };
}

function setTransition(clipId, type, duration) {
  const c = clipById(clipId);
  if (!c) throw new Error(`No clip with id "${clipId}"`);
  if (clips.indexOf(c) === 0 && type && type !== 'none') throw new Error('The first clip has nothing to transition from');
  if (type && type !== 'none' && !TRANSITIONS[type]) {
    throw new Error(`Unknown transition "${type}"; use ${Object.keys(TRANSITIONS).join(', ')} or none`);
  }
  pushHistory();
  c.transition = normalizeTransition(type ? { type, duration: duration ?? (c.transition && c.transition.duration) } : null);
  projectChanged();
  return c;
}

// --- Compositing ---

const transBufA = document.createElement('canvas');
const transBufB = document.createElement('canvas');

const easeTransition = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// Renders a frame that sits inside a transition. sources: decoded frames
// [from, to] (export); otherwise the media elements
function drawTransitionFrame(loc, opts = {}) {
  const { from, to, k, type } = loc.trans;
  const W = previewCanvas.width, H = previewCanvas.height;
  const sub = { raw: opts.raw };
  for (const [buf, f, src] of [[transBufA, from, opts.sources && opts.sources[0]], [transBufB, to, opts.sources && opts.sources[1]]]) {
    drawFrameAt(f, { ...sub, source: src || null });
    if (buf.width !== W || buf.height !== H) { buf.width = W; buf.height = H; }
    const g = buf.getContext('2d');
    g.clearRect(0, 0, W, H);
    g.drawImage(previewCanvas, 0, 0);
  }
  const fx = TRANSITIONS[type] || TRANSITIONS.fade;
  ctx.save();
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  try {
    fx.draw(ctx, transBufA, transBufB, easeTransition(k), W, H);
  } catch (err) {
    console.warn('[MCR transition]', type, err);
    ctx.globalAlpha = 1;
    ctx.drawImage(k < 0.5 ? transBufA : transBufB, 0, 0);
  }
  ctx.restore();
  if (!opts.raw && (opts.guides === 'always' || (opts.guides && showSafeZones))) drawSafeZoneGuide(W, H);
  // Overlays and canvas dragging act on the clip that dominates
  frameMediaId = loc.mediaId;
  frameMedia = frameMediaId === MAIN_MEDIA ? null : mediaById(frameMediaId);
  frameClip = loc.clip;
}
