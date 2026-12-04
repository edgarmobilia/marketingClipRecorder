#!/usr/bin/env node
// MCP server for the Marketing Clip Recorder editor.
//
// Claude Code talks to this process over stdio (MCP). The editor tab
// (chrome-extension://…/editor/editor.html) connects to it over a WebSocket
// on 127.0.0.1, and every tool call is forwarded to the editor, which applies
// the change live and answers with data or a rendered frame.
//
// Env:
//   MCR_BRIDGE_PORT   WebSocket port (default 47821; must match editor/bridge.js)
//   MCR_EXTENSION_ID  if set, only this extension id may connect

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer, WebSocket } from 'ws';
import * as z from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import { transcribePcm, wordsToCues, pcm16ToWav, pcm16ToFloat32 } from './transcribe.js';

const PORT = Number(process.env.MCR_BRIDGE_PORT) || 47821;
const EXTENSION_ID = process.env.MCR_EXTENSION_ID || null;
const CALL_TIMEOUT_MS = 90_000;
const LISTEN_RETRY_MS = 5_000;

// stdout carries the MCP protocol — all logging goes to stderr
const log = (...args) => console.error('[mcr-mcp]', ...args);

// --- WebSocket bridge to the editor ---
//
// Every Claude Code session starts its own copy of this server, but the editor
// only knows one port. The first server to bind it is the OWNER and talks to
// the editor. Later servers become PROXIES: they connect to the owner on
// /proxy and forward their calls, so every session can drive the same editor.
// When the owner exits, its proxies race to bind the port and one takes over.
// If the port is held by something that is not a clip-editor server, calls
// fail with an error that says so (role "blocked").

const HANDSHAKE_MS = 2_000;
const STARTUP_WAIT_MS = 3_000;

const bridge = {
  role: 'starting',          // 'owner' | 'proxy' | 'blocked' | 'starting'
  blockedReason: null,
  proxies: new Set(),        // owner: connected proxy sockets
  upstream: null,            // proxy: socket to the owner
  ownerPid: null,            // proxy: pid reported by the owner
};

let editor = null;          // owner: the currently connected editor socket
let nextCallId = 1;
const pending = new Map();  // id -> { resolve, reject, timer } (editor calls, or upstream calls when proxy)

function isAllowedOrigin(origin) {
  // The Windows desktop app (desktop/) serves the same editor from app://local
  if (origin === 'app://local') return true;
  if (!origin || !origin.startsWith('chrome-extension://')) return false;
  return !EXTENSION_ID || origin === `chrome-extension://${EXTENSION_ID}`;
}

const sendJson = (ws, obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

function settle(id, msg) {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id);
  clearTimeout(call.timer);
  if (msg.error) call.reject(new Error(msg.error.message || 'Editor error'));
  else call.resolve(msg.result);
}

function rejectAll(reason) {
  for (const [id, call] of pending) {
    clearTimeout(call.timer);
    call.reject(new Error(reason));
    pending.delete(id);
  }
}

function setRole(role, reason = null) {
  if (bridge.role !== role) log(`bridge role: ${role}${reason ? ` (${reason})` : ''}`);
  bridge.role = role;
  bridge.blockedReason = reason;
}

function startBridge() {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: PORT,
    // /editor: the extension (browsers always send Origin, so check it).
    // /proxy: another copy of this server (Node sends no Origin; a web page cannot omit it).
    verifyClient: ({ origin, req }) => {
      const path = (req.url || '').split('?')[0];
      if (path === '/editor') return isAllowedOrigin(origin);
      if (path === '/proxy') return !origin;
      return false;
    },
  });

  wss.on('listening', () => {
    setRole('owner');
    log(`bridge listening on ws://127.0.0.1:${PORT}/editor`);
  });

  wss.on('error', (err) => {
    wss.close();
    if (err.code === 'EADDRINUSE') {
      connectAsProxy();
    } else {
      setRole('blocked', `cannot listen on 127.0.0.1:${PORT}: ${err.message}`);
      setTimeout(startBridge, LISTEN_RETRY_MS);
    }
  });

  wss.on('connection', (ws, req) => {
    if ((req.url || '').startsWith('/proxy')) acceptProxy(ws);
    else acceptEditor(ws);
  });
}

function acceptEditor(ws) {
  // Newest editor tab wins
  if (editor && editor !== ws) editor.close(4000, 'Replaced by a newer editor tab');
  editor = ws;
  log('editor connected');
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.id !== undefined) settle(msg.id, msg);
  });
  ws.on('close', () => {
    if (editor === ws) editor = null;
    log('editor disconnected');
  });
}

// Owner side: forward a proxy's calls to the editor and send back the answer
function acceptProxy(ws) {
  bridge.proxies.add(ws);
  log(`proxy connected (${bridge.proxies.size} other session(s))`);
  sendJson(ws, { type: 'hello', app: 'mcr-mcp', pid: process.pid });
  ws.on('message', async (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.id === undefined || !msg.method) return;
    try {
      const result = msg.method === '__status' ? ownerStatus() : await callEditorLocal(msg.method, msg.params);
      sendJson(ws, { id: msg.id, result });
    } catch (err) {
      sendJson(ws, { id: msg.id, error: { message: err.message } });
    }
  });
  ws.on('close', () => {
    bridge.proxies.delete(ws);
    log('proxy disconnected');
  });
}

// Proxy side: the port is taken; check it is a clip-editor server and relay through it
function connectAsProxy() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/proxy`);
  let greeted = false;
  const handshake = setTimeout(() => ws.terminate(), HANDSHAKE_MS);

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!greeted) {
      if (msg.type !== 'hello' || msg.app !== 'mcr-mcp') return ws.terminate();
      greeted = true;
      clearTimeout(handshake);
      bridge.upstream = ws;
      bridge.ownerPid = msg.pid ?? null;
      setRole('proxy', `port ${PORT} is owned by clip-editor server pid ${bridge.ownerPid} (another Claude session)`);
      return;
    }
    if (msg.id !== undefined) settle(msg.id, msg);
  });

  ws.on('error', () => { /* 'close' follows */ });

  ws.on('close', () => {
    clearTimeout(handshake);
    if (bridge.upstream === ws) {
      bridge.upstream = null;
      bridge.ownerPid = null;
      rejectAll('The clip-editor server that owned the bridge exited; retry the call.');
      // Owner gone: race the other proxies for the port (jitter avoids a stampede)
      setRole('starting');
      setTimeout(startBridge, 200 + Math.random() * 600);
    } else if (!greeted) {
      setRole('blocked',
        `port ${PORT} is held by a process that did not answer as a clip-editor server — most likely an ` +
        `older clip-editor server started by another Claude session (close that session or kill that ` +
        `"node mcp/server.js" process), or an unrelated program. Retrying every ${LISTEN_RETRY_MS / 1000}s.`);
      setTimeout(startBridge, LISTEN_RETRY_MS);
    }
  });
}

function ownerStatus() {
  return {
    editor_connected: !!editor && editor.readyState === editor.OPEN,
    owner_pid: process.pid,
    other_sessions: bridge.proxies.size,
  };
}

function callEditorLocal(method, params = {}) {
  if (!editor || editor.readyState !== editor.OPEN) {
    return Promise.reject(new Error(
      'No clip editor is connected. Record a clip (or reopen the editor tab) in Chrome with the ' +
      'Marketing Clip Recorder extension; the editor connects automatically and shows "Claude: connected".'));
  }
  return sendCall(editor, method, params, 'Editor');
}

function sendCall(ws, method, params, who) {
  const id = nextCallId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${who} did not answer "${method}" within ${CALL_TIMEOUT_MS / 1000}s`));
    }, CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

// Right after start-up the role may not be settled yet (listening / handshake)
async function settledRole() {
  const until = Date.now() + STARTUP_WAIT_MS;
  while (bridge.role === 'starting' && Date.now() < until) await new Promise(r => setTimeout(r, 50));
  return bridge.role;
}

async function callEditor(method, params = {}) {
  const role = await settledRole();
  if (role === 'owner') return callEditorLocal(method, params);
  if (role === 'proxy' && bridge.upstream?.readyState === bridge.upstream?.OPEN) {
    return sendCall(bridge.upstream, method, params, 'The owning clip-editor server');
  }
  if (role === 'blocked') throw new Error(`Clip editor bridge unavailable: ${bridge.blockedReason}`);
  throw new Error(`Clip editor bridge is still starting on port ${PORT}; retry in a moment.`);
}

async function bridgeStatus() {
  const role = await settledRole();
  const base = { role, port: PORT, pid: process.pid };
  if (role === 'owner') return { ...base, ...ownerStatus() };
  if (role === 'proxy') {
    try {
      const owner = await sendCall(bridge.upstream, '__status', {}, 'The owning clip-editor server');
      return {
        ...base, ...owner,
        note: 'Another Claude session owns the bridge port; this session relays through it. Both can edit the ' +
          'same clip, so avoid editing from two sessions at once.',
      };
    } catch (err) {
      return { ...base, editor_connected: false, error: err.message };
    }
  }
  return { ...base, editor_connected: false, error: bridge.blockedReason || 'starting' };
}

// --- Tool result helpers ---

const asText = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

// --- The user's editing guidelines (.md) ---
// The editor stores a path (file or folder); this server reads it. The
// MCR_GUIDELINES environment variable is used when the editor has none.

const GUIDELINES_MAX_BYTES = 200_000;

async function readGuidelines(p) {
  if (!p) return null;
  const target = path.resolve(p);
  let st;
  try { st = await fs.stat(target); } catch { return { path: target, error: 'Not found on this computer' }; }
  let files;
  if (st.isDirectory()) {
    files = (await fs.readdir(target))
      .filter(f => /\.(md|markdown|txt)$/i.test(f))
      .sort((a, b) => a.localeCompare(b))
      .map(f => path.join(target, f));
    if (!files.length) return { path: target, error: 'The folder has no .md files' };
  } else {
    files = [target];
  }
  const out = [];
  let total = 0;
  for (const f of files) {
    let text = await fs.readFile(f, 'utf8');
    if (total + text.length > GUIDELINES_MAX_BYTES) text = text.slice(0, Math.max(0, GUIDELINES_MAX_BYTES - total)) + '\n…(truncated)';
    total += text.length;
    out.push({ file: path.basename(f), text });
    if (total >= GUIDELINES_MAX_BYTES) break;
  }
  return { path: target, files: out };
}

async function editorGuidelines(fromProject) {
  const p = fromProject !== undefined ? fromProject
    : (await callEditor('get_settings').catch(() => ({}))).guidelines_path;
  return readGuidelines(p || process.env.MCR_GUIDELINES || '');
}

function asImage(result, caption) {
  const { image, mime, ...meta } = result;
  return {
    content: [
      { type: 'image', data: image, mimeType: mime || 'image/jpeg' },
      { type: 'text', text: caption ? `${caption}\n${JSON.stringify(meta)}` : JSON.stringify(meta) },
    ],
  };
}

async function run(fn) {
  try {
    return await fn();
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
}

// --- MCP server ---

// --- Director playbook: how Claude should edit, sent as server instructions ---

const DIRECTOR_GUIDE = `
You are the editor/director of short product-demo clips (marketing). The user records; you decide and improve.
Prefer making good decisions yourself over asking the user to tweak sliders — then summarise what you changed.

USER GUIDELINES
- get_project returns user_guidelines when the user saved a path to their own .md instructions (brand, tone,
  pacing, formats…). Read them first; where they disagree with this guide, the user's guidelines win.

WORKFLOW
1. get_project (events with element labels, texts, timeline clips + cuts, media, camera, cursor) and analyze_video
   (scene changes, frozen stretches).
2. get_contact_sheet of the whole clip (rendered=false) to understand the story; get_frame on key moments.
3. Plan the cut: what is the one message? Which steps matter? What is waiting time?
4. Apply with apply_edits (many changes, ONE undo step). Then verify with get_contact_sheet / get_frame (rendered=true)
   and fix what looks off. Never claim something looks good without having looked at a rendered frame.
5. Tell the user in a few lines what you did and why; offer 1–2 optional alternatives. Export only when asked.

PACING (most important)
- Dead time kills demos. Frozen stretches (analyze_video static_ranges) > 1.5 s: cut. Pure waiting (loading,
  spinners, nothing to read): speed up 3–6×.
- Never speed up stretches with clicks, typing or something to read beyond 1.5× — viewers must follow the
  action. Over-accelerated demos feel rushed; cutting dead time beats speeding everything up.
- Aim for a tight final length (often 20–60 s). Keep ~0.3–0.6 s of context around actions.
- Typing long text: speed up 1.5–2× after the first word or two.
- Footage with speech: you cannot hear it, so LOOK at it — get_waveform shows the loudness with every pause
  (exact times). Put every cut inside a pause, ~0.1–0.15 s from the words, never mid-word; zoom in (4–10 s
  window) to place it precisely, and check again with get_waveform after cutting. Trim with trim_clip / split_clip.

ZOOM & CAMERA (taste)
- Auto zoom (element-sized) is on by default and usually right; only override zoom_level when a frame proves it wrong.
- Not every click deserves a zoom: disable zooms on navigation clicks, repeated/accidental clicks, and clicks
  that open a new page (zoom out instead — use a wide shot, scale 1). Keep zooms on the 3–6 key actions.
- Close actions in the same area should share one zoom (merge_gap_ms 2000–3500; clicks far apart ease out between them automatically).
- motion: "smooth" for most marketing, "snappy" for energetic/social clips, "calm" for enterprise/tutorials.
- Use director shots (add_shot) for intent: wide shot after a scene change, close-up on a result (chart, success
  message) that has no click on it. 1.5–2.0× close-ups read best; avoid > 2.2× (loses the context around the element).
- frame.enabled gives the polished "product video" look; padding 0.04–0.08. Prefer a calm solid background (near-black,
  off-white, or a muted brand tint); a subtle two-tone gradient at most — no saturated multi-colour gradients.

TEXT
- Short: titles ≤ 6 words, callouts ≤ 4 words, captions ≤ 10. One message on screen at a time (max 2 elements).
- Opening title (1.5–2.5 s), then step callouts pointing at the element (anchor "video", use the event's
  element_rect / x,y), and a closing title/CTA. Match the language of the recorded UI unless told otherwise.
- Timing: appear ~0.3 s before the action, stay ≥ 1.2 s, never overlap the element they point at.

TEXT LOOK — editorial, not "AI template" (think Linear / Stripe / Apple / Notion launch videos)
- The style defaults are already designed that way: start from them and override as little as possible.
- Use 1–2 styles per video (e.g. title + caption, or title + callout), same font and radius throughout (update_texts).
- Copy: concrete and specific ("Stage an empty room in 10 s"), not hype ("Unleash the magic of AI").
  Sentence case, no exclamation marks, no decorative emojis (✨🚀🔥), no ①②③ or arrows as ornaments.
- Colour: flat neutrals (near-black / white cards). The brand colour is an ACCENT only — callout tag, highlight
  ring, lower-third bar — never a big gradient box. No background_gradient, glow or "strong" shadows unless the
  user asks for that look.
- Typography: medium weights (500–600; 700 at most for one short title), no ALL CAPS sentences, no wide
  letter-spacing except on tiny labels. Keep sizes near the defaults (size 0.8–1.2).
- Motion: "fade" or "slide-up" (short, a few pixels). Don't put "pop" on everything; never stack animated texts.
- Layout: generous margins from the frame edge; left-aligned titles / lower-thirds read more editorial than
  centring everything. Check contrast on both light and dark UI with get_frame.

SOCIAL / VERTICAL (TikTok, Instagram Reels, YouTube Shorts) — when the user mentions them or "vertical"
- set_camera aspect "9:16". Layout (aspect_mode):
  · "window" (default choice for web products): a large box that follows the action on the blurred recording
    (backdrop "blur"), leaving a top band for the headline and a bottom band for a caption. window.ratio 1
    (square) reads well; 0.8 (4:5) when the UI needs height. window.y moves the box (0.5 centre, ~0.54 default).
  · "crop": full-bleed, the camera follows the action through a phone-width slice. Most immersive; best when
    each step happens in one small area. Every step must be framed by a click, cursor or shot.
  · "fit": the whole page, tiny on a phone. Only for a brief overview moment.
- Formats are independent: texts (position, size, max_width, font_size) and the layout mode are stored per
  aspect. Switch aspect, then lay out texts for that format; the other format keeps its own layout. Build the
  vertical cut after the horizontal one is good, or vice versa.
- Safe zone: TikTok / Reels UI covers the top ~10 %, bottom ~20 % and right ~14 % (get_project
  recording.safe_zone). Texts are clamped inside automatically, but place them deliberately: headline in the top
  band just under the safe edge, caption above the bottom 20 %. Verify with get_frame / get_contact_sheet
  safe_zones=true.
- Hook in the first 1–2 s: a headline stating the outcome ("Envía fichas por WhatsApp en 3 clics"), visible from
  0 s, ≤ 7 words, font_size 64–80 at 1080 px wide. Step labels 44–52, captions 36–44. Small text dies on a phone.
- One idea per video, 15–35 s total. Gentle pacing (see PACING): mobile viewers need time to read.
- Close with a short CTA (product name + what to do). Export several formats in one go with
  export_video formats ["9:16", "source"] when asked.

CURSOR
- Chrome burns the real system cursor into tab recordings while the mouse moves (it cannot be turned off).
  set_cursor draws a post-production cursor on top: keep cursor_size ≥ 40 so it covers the real one, or "none" to
  leave only the original. Arrow + subtle ripple is a safe default; the glove
  ("hand") suits playful brands. Turn off click effects on clicks you un-zoomed if they distract.

SUBTITLES (a separate track from the texts: one look, timed cues, burned into the export, also saved as .srt)
- Video with speech (voice-over, someone talking): transcribe — it runs Whisper locally and fills the track
  with word-timed cues. Pass language when you know it ("es", "en"…). If your model can listen to audio you
  may use get_audio instead and write the cues yourself; Claude cannot, so use transcribe.
- Then READ every cue and fix it with update_subtitles: brand/product names, numbers, punctuation, words the
  model misheard (check against what the frames show). Keep cues ≤ 42 characters (2 short lines), 1–6 s each,
  split at natural pauses. Changing a cue's text keeps it in sync (word times are re-spread over the cue).
- No speech: subtitles are usually not wanted (use texts). If the user asks anyway, write short narration cues
  yourself with set_subtitles from what happens (events, frames).
- Look (set_subtitle_style): "box" for product demos / tutorials, "clean" over busy footage, "social" (big,
  bold, the spoken word highlighted) for TikTok / Reels. They sit above the bottom edge — or the safe zone in
  9:16 — automatically. Keep them clear of captions / lower-thirds at the bottom: move those texts up, or
  set subtitle y. Verify with get_frame (rendered=true) on 2–3 cues.

IMAGES (add_image: a file path, a URL, or a picture already in the project)
- Use them when they carry information the recording does not: the product logo on the opening/closing card,
  a customer logo, a phone number / QR for the CTA, a photo of the result, a screenshot of something off-screen.
- Fullscreen cutaway (mode "fullscreen") for an intro/outro card or a 1.5-3 s photo beat; put the title text on
  top of it (texts render above images). fit "cover" for photos, "contain" + a calm background for logos/UI.
- Overlays: one at a time, modest size (logo w 0.08-0.15, screenshot/photo 0.3-0.45), clear of the action and of
  texts, inside the safe zone in 9:16. radius 12-24 + shadow "soft" lifts screenshots/photos; logos need neither.
- "fade" (default) or "slide-up"; "zoom"/"pop" sparingly. Check every image with get_frame (rendered=true).
- Spoken lists / key points: get_transcript for word times, then one SVG graphic per item (same template:
  size, colours, radius, font; a number or icon + 2-5 words), each appearing ~0.2 s before its item is said.
  Either one card at a time in the same spot, or a list that builds up (item n below item n-1, all ending
  together). Add them with apply_edits, check with add_image/update_image preview=true or a contact sheet, and
  nudge (dx/dy) anything that covers the action, a face, a text or the safe zone.

OPENED VIDEOS (get_project recording.imported = true)
- The user may open any finished/edited video instead of a recording (Open video… or drag & drop; you can do it
  with open_video and a file path). There are no clicks or cursor track, so the camera stays wide: frame
  moments with add_shot if needed, and use cuts, texts, subtitles and output formats as usual.

TIMELINE, CLIPS AND MEDIA (shared with the human, who edits the same timeline by hand)
- The final video is the sequence of clips on the video track (get_timeline). A clip plays [in_sec, out_sec) of one
  media file (the recording "main" or an imported video) at speed (0.1–16) and volume (0–2). Sped-up / slowed clips
  are silent. Program time = time in the final video (clip start_sec/end_sec).
- Everything else (events, texts, images, subtitles, shots, add_segment ranges, analyze_video) uses SOURCE time of
  its media file (default the recording; texts/images take media_id to sit on an imported video). They stay glued to
  the footage when clips are trimmed, split, reordered or sped up; whatever falls outside every clip is not shown.
- get_frame / get_contact_sheet / seek take timebase "program" to look at the final cut (use it to verify an edit)
  or "source" (default) to look at a file's own time.
- import_media adds a video file to the bin (optionally straight onto the timeline); add_clip / split_clip /
  update_clip / move_clip / remove_clip edit the track. add_segment is the quick way to cut or speed up a source range.
- Create what is missing: create_transition / create_effect / create_sound make new looks from JSON recipes with
  math expressions (no code). Check the preview image they return before using them; they persist for the user's
  next videos (list_fx). Effects go on the Effects track with add_effect (program time).
- Transitions (update_clip transition): use sparingly — a hard cut is right between most steps of a demo. Use a
  short cross-fade (0.3–0.5 s) between scenes or files, dip-black for a change of topic / before the closing card,
  slide/push for "next step" in social formats. One or two kinds per video, never a different one at every cut.
- Audio track: music, voice-over and sound effects (add_audio_clip), in PROGRAM time, mixed with the clips' own
  sound. Keep a music bed low (volume 0.15–0.3) when there is speech, with 1–2 s fades.
- The human may have arranged clips by hand: read get_timeline before restructuring and don't undo their choices
  without saying so.

Everything is data: never edit the editor's source code to change a look. If something cannot be expressed with the
tools, say what is missing.
`.trim();

const server = new McpServer({ name: 'clip-editor', version: '1.6.0' }, { instructions: DIRECTOR_GUIDE });

const STYLE_HELP =
  'Styles are layout presets with a sober default look: "title" (statement on a solid dark card, left-aligned ' +
  'text, x/y = box centre), "caption" (one-line subtitle on a dark card, x/y = centre), "lower-third" (light card ' +
  'with a thin accent bar, x = left edge, y = vertical centre), "callout" (small accent tag whose pointer touches ' +
  'x/y — use anchor "video" and an event\'s x/y or element_rect centre), "highlight" (thin accent outline of a w×h ' +
  'box centred on x/y, optional label; use an event\'s element_rect), "text" (no box; ink auto-switches dark/white ' +
  'with the background). ' +
  'anchor "screen" = fixed on the output frame; "video" = glued to the recorded page so it follows zoom/pan. ' +
  'Coordinates are 0–1 fractions of the frame (screen) or of the recorded page (video). ' +
  'LOOK: every visual property can be overridden with the design fields (background, background_gradient, ' +
  'text_color, border_color/border_width, radius, padding, font_family — any Google Fonts name —, font_weight, ' +
  'font_size, italic, uppercase, letter_spacing, line_height, align, max_width, shadow, opacity, rotation, ' +
  'text_stroke_*, accent_bar). Lengths are pixels at 1080p and scale with the video. Colours are any CSS colour. ' +
  'Pass null to a design field to restore the style default, or reset_design=true to clear all overrides. ' +
  'Changes apply live — never edit the editor source code to change how a text looks; if a look truly cannot be ' +
  'expressed with these fields, tell the user what is missing instead.';

const color = z.string().describe('Any CSS colour: "#7dd3fc", "rgb(…)", "hsl(…)", "white"…');
const nullable = (schema) => schema.nullable();

const designFields = {
  background: nullable(z.string()).describe('Box fill colour, or "transparent" for no box'),
  background_gradient: nullable(z.array(color).min(2).max(4)).describe('Gradient fill (overrides background)'),
  gradient_angle: nullable(z.number()).describe('Degrees, CSS convention: 90 = left→right (default), 180 = top→bottom'),
  text_color: nullable(color).describe('Any CSS colour, or "auto" = near-black or white, whichever reads on the background (plain "text" default)'),
  border_color: nullable(color),
  border_width: nullable(z.number().min(0).max(60)).describe('px at 1080p; 0 = no border'),
  radius: nullable(z.union([z.number().min(0).max(400), z.literal('pill')])).describe('Corner radius px at 1080p, or "pill"'),
  padding_x: nullable(z.number().min(0).max(400)).describe('px at 1080p'),
  padding_y: nullable(z.number().min(0).max(400)).describe('px at 1080p'),
  font_family: nullable(z.string()).describe('Google Fonts family name, e.g. "Poppins", "Montserrat", "Bebas Neue"'),
  font_weight: nullable(z.number().int().min(100).max(900)),
  font_size: nullable(z.number().min(8).max(400)).describe('px at 1080p (overrides the style size; `size` still multiplies it)'),
  italic: nullable(z.boolean()),
  uppercase: nullable(z.boolean()),
  letter_spacing: nullable(z.number().min(-20).max(60)).describe('px at 1080p'),
  line_height: nullable(z.number().min(0.8).max(3)).describe('Multiple of font size'),
  align: nullable(z.enum(['left', 'center', 'right'])),
  max_width: nullable(z.number().min(0.05).max(1)).describe('Wrap width as a fraction of frame width'),
  shadow: nullable(z.enum(['none', 'soft', 'strong', 'glow'])),
  shadow_color: nullable(color),
  opacity: nullable(z.number().min(0).max(1)),
  rotation: nullable(z.number().min(-180).max(180)).describe('Degrees'),
  text_stroke_color: nullable(color).describe('Outline around the letters'),
  text_stroke_width: nullable(z.number().min(0).max(40)).describe('px at 1080p'),
  accent_bar: nullable(z.boolean()).describe('Accent bar on the left (lower-third default)'),
  reset_design: z.boolean().describe('Clear all design overrides before applying the others'),
};

const textFields = {
  text: z.string().describe('Text to show; use \\n for line breaks'),
  start_sec: z.number().min(0).describe('When the text appears (seconds)'),
  media_id: z.string().describe('Media whose source time start/end use (default the recording)'),
  end_sec: z.number().min(0).describe('When the text disappears (seconds)'),
  style: z.enum(['title', 'caption', 'lower-third', 'callout', 'highlight', 'text']),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1).describe('highlight only: box width'),
  h: z.number().min(0).max(1).describe('highlight only: box height'),
  anchor: z.enum(['screen', 'video']),
  animation: z.enum(['fade', 'slide-up', 'pop', 'typewriter', 'none']),
  size: z.number().min(0.3).max(4).describe('Overall size multiplier, 1 = as designed'),
  accent: color.describe('Colour of the callout bubble, highlight ring and lower-third bar'),
  ...designFields,
};
const optionalTextFields = Object.fromEntries(Object.entries(textFields).map(([k, v]) => [k, v.optional()]));

server.registerTool('get_project', {
  title: 'Get clip project',
  description:
    'Returns the clip being edited: duration and resolution, every recorded event (clicks and typing) with its ' +
    'time, position, the label/role of the element that was clicked, page title, element_rect, and its zoom settings; ' +
    'the camera options; all text overlays, images (and image_assets) and subtitles. Call this first.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, () => run(async () => {
  const project = await callEditor('get_project');
  const g = await editorGuidelines(project.settings ? project.settings.guidelines_path : undefined);
  // The user's guidelines first: they override the director defaults
  return asText(g ? { user_guidelines: g, ...project } : project);
}));

server.registerTool('get_guidelines', {
  title: 'Get the user\'s editing guidelines',
  description:
    'Returns the user\'s own instructions for editing their videos (.md files at the path saved in the editor\'s ' +
    '"Claude guidelines" button). get_project already includes them as user_guidelines; follow them over the defaults.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, () => run(async () => asText((await editorGuidelines()) || { path: null, note: 'No guidelines path saved yet.' })));

server.registerTool('set_guidelines_path', {
  title: 'Save the path to the editing guidelines',
  description:
    'Saves (in the editor) the path of a .md file or a folder of .md files with how the user wants their videos ' +
    'edited. Use it when the user tells you where their guidelines are. Pass an empty path to clear it.',
  inputSchema: { path: z.string().describe('Absolute path of a .md file or a folder of .md files; "" clears it') },
}, (args) => run(async () => {
  if (args.path) {
    const g = await readGuidelines(args.path);
    if (g.error) throw new Error(`${g.path}: ${g.error}`);
  }
  const saved = await callEditor('set_guidelines_path', { path: args.path ? path.resolve(args.path) : '' });
  return asText({ ...saved, preview: args.path ? await readGuidelines(args.path) : null });
}));

server.registerTool('get_status', {
  title: 'Bridge status',
  description:
    'Reports whether the clip editor is reachable from this session. role "owner" = this session holds the ' +
    'bridge port; "proxy" = another Claude session holds it and this one relays through it (works normally); ' +
    '"blocked" = the port is taken by something else (error says what to do). editor_connected tells whether ' +
    'an editor tab is open. Call it when a tool says no editor is connected.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, () => run(async () => asText(await bridgeStatus())));

server.registerTool('get_frame', {
  title: 'Get video frame',
  description:
    'Renders one frame of the clip and returns it as an image so you can see it. rendered=true shows the final ' +
    'output (zoom + texts); rendered=false shows the untouched footage. Also moves the editor playhead there. ' +
    'timebase "source" (default): time_sec in the recording (or media_id\'s file); "program": time in the final video.',
  inputSchema: {
    time_sec: z.number().min(0).optional().describe('Time in seconds (default: the playhead)'),
    timebase: z.enum(['source', 'program']).optional(),
    media_id: z.string().optional().describe('With timebase source: an imported video instead of the recording'),
    rendered: z.boolean().optional().describe('Default true'),
    max_width: z.number().int().min(160).max(3840).optional().describe('Default 1280'),
    safe_zones: z.boolean().optional().describe('Shade the area the TikTok / Reels UI covers (9:16 only); never exported'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asImage(await callEditor('get_frame', args), `Frame at ${args.time_sec}s`)));

server.registerTool('get_contact_sheet', {
  title: 'Get contact sheet',
  description:
    'Returns a grid of thumbnails (one image) to review the whole clip at a glance. Pass explicit times, or count ' +
    'for evenly spaced frames. Each cell is labelled with its time.',
  inputSchema: {
    times: z.array(z.number().min(0)).max(48).optional().describe('Seconds; overrides count'),
    timebase: z.enum(['source', 'program']).optional().describe('program = sample the final video (after cuts / clips)'),
    media_id: z.string().optional(),
    count: z.number().int().min(1).max(48).optional().describe('Default 12'),
    columns: z.number().int().min(1).max(8).optional().describe('Default 4'),
    rendered: z.boolean().optional().describe('Default true'),
    thumb_width: z.number().int().min(120).max(960).optional().describe('Default 480'),
    safe_zones: z.boolean().optional().describe('Shade the area the TikTok / Reels UI covers (9:16 only)'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asImage(await callEditor('get_contact_sheet', args))));

server.registerTool('seek', {
  title: 'Move playhead',
  description: 'Moves the editor playhead so the user sees that moment in the preview.',
  inputSchema: { time_sec: z.number().min(0), timebase: z.enum(['source', 'program']).optional(), media_id: z.string().optional() },
}, (args) => run(async () => asText(await callEditor('seek', args))));

server.registerTool('update_events', {
  title: 'Update zoom events',
  description:
    'Edits recorded events by index (from get_project): enable/disable the zoom for an event, change zoom level ' +
    '(1.05–4), timings, shift its time, or move its focus point. Disable noisy events (accidental or repeated ' +
    'clicks) rather than leaving them. Undoable.',
  inputSchema: {
    updates: z.array(z.object({
      index: z.number().int().min(0),
      enabled: z.boolean().optional().describe('Zoom on this event'),
      zoom_auto: z.boolean().optional().describe('true = size the zoom from the element again'),
      click_effect: z.boolean().optional().describe('Show the click effect on this click'),
      zoom_level: z.number().optional().describe('Fixed level (turns auto zoom off for this event)'),
      zoom_in_ms: z.number().optional(),
      hold_ms: z.number().optional(),
      zoom_out_ms: z.number().optional(),
      offset_ms: z.number().optional().describe('Shift the zoom peak relative to the event'),
      t_sec: z.number().optional().describe('Move the event itself'),
      x: z.number().min(0).max(1).optional().describe('Focus point'),
      y: z.number().min(0).max(1).optional(),
    })).min(1),
  },
}, (args) => run(async () => asText(await callEditor('update_events', args))));

server.registerTool('set_camera', {
  title: 'Set camera & framing',
  description:
    'Global camera behaviour. motion: "smooth" | "snappy" (quick, slight overshoot) | "calm" (slow, loose follow). ' +
    'auto_zoom: zoom level chosen from each clicked element\'s size (recommended); zoom_intensity scales it ' +
    '(0.5–2, 1 = default). follow_cursor: pan with the cursor while zoomed. merge_gap_ms: nearby zooms stay ' +
    'zoomed in between. motion_blur on fast camera moves. speed_badge: show the "⏩ N×" tag on speed-ups ' +
    '(turn off for a seamless marketing cut). aspect: output format — "source" (as recorded), "16:9", ' +
    '"9:16" (Reels/TikTok/Shorts), "1:1", "4:5"; aspect_mode "crop" fills the format and the camera follows the ' +
    'action through the narrower window (auto zoom accounts for it; scale-1 shots show the crop, not the whole page), ' +
    '"window" is a large box (window.ratio w/h, window.y centre 0–1) that follows the action on the backdrop, with ' +
    'bands for a headline and caption — the usual vertical SaaS layout; ' +
    '"fit" shows the whole recording on the frame background. aspect_mode, backdrop and window are stored per ' +
    'format like texts. backdrop: what fills the space around a fit ' +
    'layout or frame — "color" (frame.background) or "blur" (the recording itself, blurred: the usual look for ' +
    'vertical SaaS demos, with a headline in the top band). Text positions, size, max_width and font_size are ' +
    'stored per format: switching aspect restores that format\'s text layout, so lay texts out again for a new ' +
    'format. 9:16 has a safe zone (get_project recording.safe_zone) that the TikTok / Reels UI covers; texts are ' +
    'kept inside it automatically. frame: inset the recording on a background ' +
    '(enabled, padding 0–0.2 of the height, radius px@1080, background colour or 2–4 colour gradient, shadow). ' +
    'Long pans while zoomed in automatically pull back mid-way for orientation. Undoable.',
  inputSchema: {
    motion: z.enum(['smooth', 'snappy', 'calm']).optional(),
    auto_zoom: z.boolean().optional(),
    zoom_intensity: z.number().min(0.5).max(2).optional(),
    follow_cursor: z.boolean().optional(),
    merge_gap_ms: z.number().min(0).max(10000).optional(),
    motion_blur: z.boolean().optional(),
    speed_badge: z.boolean().optional(),
    aspect: z.enum(['source', '16:9', '9:16', '1:1', '4:5']).optional(),
    aspect_mode: z.enum(['crop', 'window', 'fit']).optional(),
    backdrop: z.enum(['color', 'blur']).optional(),
    window: z.object({
      ratio: z.number().min(0.56).max(1.78).optional().describe('Box width / height; 1 = square (default), 0.8 = 4:5'),
      y: z.number().min(0.25).max(0.75).optional().describe('Box centre, 0–1 of the frame height (default 0.54)'),
    }).optional(),
    frame: z.object({
      enabled: z.boolean().optional(),
      padding: z.number().min(0).max(0.2).optional(),
      radius: z.number().min(0).max(120).optional(),
      background: z.union([z.string(), z.array(z.string()).min(2).max(4)]).optional(),
      shadow: z.boolean().optional(),
    }).optional(),
  },
}, (args) => run(async () => asText(await callEditor('set_camera', args))));

const SHOT_HELP =
  'A shot overrides the automatic camera between start_sec and end_sec (source time), blending in/out over ' +
  'transition_ms. scale 1 = wide shot (whole page); 1.5–2.5 = close-up centred on x,y (0–1 of the recorded page). ' +
  'Use for intent the clicks don\'t express: show a result, re-establish context after a page change.';

server.registerTool('add_shot', {
  title: 'Add camera shot',
  description: `Adds a director shot. Undoable. ${SHOT_HELP}`,
  inputSchema: {
    start_sec: z.number().min(0),
    end_sec: z.number().min(0),
    scale: z.number().min(1).max(4),
    x: z.number().min(0).max(1).optional().describe('Default 0.5'),
    y: z.number().min(0).max(1).optional().describe('Default 0.5'),
    transition_ms: z.number().min(0).max(3000).optional().describe('Default 600'),
  },
}, (args) => run(async () => asText(await callEditor('add_shot', args))));

server.registerTool('update_shot', {
  title: 'Update camera shot',
  description: `Changes a shot by id. ${SHOT_HELP}`,
  inputSchema: {
    id: z.string(),
    start_sec: z.number().min(0).optional(),
    end_sec: z.number().min(0).optional(),
    scale: z.number().min(1).max(4).optional(),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    transition_ms: z.number().min(0).max(3000).optional(),
  },
}, (args) => run(async () => asText(await callEditor('update_shot', args))));

server.registerTool('remove_shot', {
  title: 'Remove camera shot',
  description: 'Deletes a shot by id. Undoable.',
  inputSchema: { id: z.string() },
}, (args) => run(async () => asText(await callEditor('remove_shot', args))));

server.registerTool('analyze_video', {
  title: 'Analyse the recording',
  description:
    'Looks at the actual pixels: scene_changes_sec (page loads, navigation, modals), static_ranges (the picture ' +
    'is frozen — safe to cut), and activity_per_second (0–1). Takes a few seconds for long clips; cached after.',
  inputSchema: {
    fps: z.number().min(0.5).max(8).optional().describe('Samples per second (default 2)'),
    min_static_sec: z.number().min(0.5).optional().describe('Shortest frozen stretch to report (default 2)'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asText(await callEditor('analyze_video', args))));

server.registerTool('apply_edits', {
  title: 'Apply many edits at once',
  description:
    'Runs several editor operations in order as ONE undo step. ops: [{ method, params }] where method is any ' +
    'editing tool name (update_events, set_camera, add_text, update_text, update_texts, remove_text, add_segment, ' +
    'add_clip, update_clip, split_clip, move_clip, remove_clip, add_audio_clip, update_audio_clip, remove_audio_clip, ' +
    'add_effect, update_effect, remove_effect, ' +
    'add_shot, update_shot, remove_shot, add_image, update_image, remove_image, ' +
    'set_cursor, set_subtitles, ' +
    'update_subtitles, set_subtitle_style) and params its arguments. ' +
    'Returns each result or error; failed ops do not stop the rest.',
  inputSchema: {
    ops: z.array(z.object({ method: z.string(), params: z.record(z.string(), z.any()).optional() })).min(1).max(200),
  },
}, (args) => run(async () => {
  // Pictures named by path / url are read here, before the ops reach the editor
  const ops = await Promise.all(args.ops.map(async (op) => (
    ['add_image', 'update_image'].includes(op.method) && op.params
      ? { ...op, params: await resolveImageSource(op.params) }
      : op)));
  return asText(await callEditor('apply_edits', { ops }));
}));

server.registerTool('add_text', {
  title: 'Add text overlay',
  description: `Adds a floating text overlay and returns it with its id. ${STYLE_HELP}`,
  inputSchema: {
    ...optionalTextFields,
    text: textFields.text,
    start_sec: textFields.start_sec,
    end_sec: textFields.end_sec,
  },
}, (args) => run(async () => asText(await callEditor('add_text', args))));

server.registerTool('update_text', {
  title: 'Update text overlay',
  description: `Changes any field of an existing text overlay by id. ${STYLE_HELP}`,
  inputSchema: { id: z.string(), ...optionalTextFields },
}, (args) => run(async () => asText(await callEditor('update_text', args))));

server.registerTool('update_texts', {
  title: 'Update several text overlays',
  description:
    'Applies the same changes to several texts in one undo step — e.g. a consistent brand look ' +
    '(font, colours, border) for every text. Omit ids to change all texts. ' + STYLE_HELP,
  inputSchema: {
    ids: z.array(z.string()).optional().describe('Text ids; omit for all texts'),
    ...Object.fromEntries(Object.entries(optionalTextFields).filter(([k]) => !['text', 'start_sec', 'end_sec'].includes(k))),
  },
}, (args) => run(async () => asText(await callEditor('update_texts', args))));

server.registerTool('remove_text', {
  title: 'Remove text overlay',
  description: 'Deletes a text overlay by id. Undoable.',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
}, (args) => run(async () => asText(await callEditor('remove_text', args))));

// --- Images ---

const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.avif': 'image/avif',
};
const IMAGE_MAX_MB = 25;

// Inline SVG markup -> a self-contained SVG file. An <img> needs the xmlns, and an
// explicit width/height (from the viewBox) or it reports no size / the wrong aspect
function normalizeSvg(svg) {
  let s = String(svg).trim().replace(/^<\?xml[^>]*>\s*/, '');
  const open = /^<svg\b[^>]*>/i.exec(s);
  if (!open) throw new Error('svg must be SVG markup starting with <svg');
  let tag = open[0];
  if (!/\sxmlns=/.test(tag)) tag = tag.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const hasW = /\swidth=/.test(tag), hasH = /\sheight=/.test(tag);
  const vb = /\sviewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/.exec(tag);
  if (!vb && (!hasW || !hasH)) throw new Error('svg needs a viewBox (or width and height) so its size is known');
  if (vb && !hasW) tag = tag.replace(/^<svg/i, `<svg width="${vb[1]}"`);
  if (vb && !hasH) tag = tag.replace(/^<svg/i, `<svg height="${vb[2]}"`);
  s = tag + s.slice(open[0].length);
  if (s.length > 2e6) throw new Error('svg is too large (2 MB max)');
  return s;
}

// { path | url | svg, ...rest } -> { data (base64), mime, name, ...rest }
async function resolveImageSource(params) {
  const { path: file, url, svg, ...rest } = params;
  if ([file, url, svg].filter(Boolean).length > 1) throw new Error('Pass only one of path, url or svg');
  if (svg) {
    return { ...rest, data: Buffer.from(normalizeSvg(svg), 'utf8').toString('base64'), mime: 'image/svg+xml', name: rest.name || 'graphic.svg' };
  }
  if (file) {
    const abs = path.resolve(file);
    const mime = IMAGE_MIME[path.extname(abs).toLowerCase()];
    if (!mime) throw new Error(`Unsupported image type "${path.extname(abs)}"; use ${Object.keys(IMAGE_MIME).join(', ')}`);
    const { size } = await fs.stat(abs);
    if (size > IMAGE_MAX_MB * 1e6) throw new Error(`The image is ${Math.round(size / 1e6)} MB; the limit is ${IMAGE_MAX_MB} MB.`);
    return { ...rest, data: (await fs.readFile(abs)).toString('base64'), mime, name: rest.name || path.basename(abs) };
  }
  if (url) {
    const dataUrl = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url);
    if (dataUrl) return { ...rest, data: dataUrl[2], mime: dataUrl[1], name: rest.name || 'pasted image' };
    if (!/^https?:\/\//i.test(url)) throw new Error('url must be http(s):// or a data:image/...;base64 URL');
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Downloading the image failed: HTTP ${res.status}`);
    const pathname = new URL(url).pathname;
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim()
      || IMAGE_MIME[path.extname(pathname).toLowerCase()] || '';
    if (!mime.startsWith('image/')) throw new Error(`The url is not an image (content-type "${mime || 'unknown'}")`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > IMAGE_MAX_MB * 1e6) throw new Error(`The image is ${Math.round(buf.length / 1e6)} MB; the limit is ${IMAGE_MAX_MB} MB.`);
    const name = rest.name || decodeURIComponent(path.basename(pathname)) || 'image';
    return { ...rest, data: buf.toString('base64'), mime, name };
  }
  return rest;
}

const IMAGE_HELP =
  'Images are pictures placed on the video: a logo, a screenshot, a product photo, a QR code, a sticker ' +
  '(mode "overlay"), or a full-frame cutaway / title card / photo that replaces the recording for a moment ' +
  '(mode "fullscreen"; fit "cover" fills and crops, "contain" shows the whole picture on `background`; ' +
  'ken_burns adds a slow push-in). Overlay: x/y = centre, w = width, all 0-1 fractions of the output frame ' +
  '(anchor "screen") or of the recorded page (anchor "video" - glued to the page, follows zoom/pan). Height ' +
  "follows the picture's aspect ratio. Times are SOURCE seconds like texts. Images sit under texts and " +
  'subtitles, so a title can go on top of a fullscreen picture. Position/size are stored per output format ' +
  '(aspect), like texts. radius / border_width are px at 1080p. The picture comes from path (a file on this ' +
  'computer), url (http(s) or data:image), svg (markup you write yourself - see below) or asset_id (a picture ' +
  'already in the project - reuse it instead of sending it again; get_project lists image_assets). ' +
  'SVG GRAPHICS: draw your own cards, icons, badges, list items, numbers, charts as SVG and pass it in svg. Give ' +
  'the root a viewBox (its aspect is the image aspect); draw at roughly the size it will show (e.g. 800x240 for a ' +
  'card that is w 0.4 of a 1920 frame). Text inside an SVG image can only use fonts installed on the computer: ' +
  'font-family "Segoe UI, Arial, sans-serif"; no external <image href> or @import (they do not load). Use text ' +
  'overlays instead when plain text is enough. preview=true returns the rendered frame so you can check it, then ' +
  'nudge with update_image dx/dy (fractions of the frame) until it sits right.';

const imageFields = {
  start_sec: z.number().min(0).describe('When the image appears (source seconds)'),
  media_id: z.string().optional().describe('Media whose source time start/end use (default the recording)'),
  end_sec: z.number().min(0).describe('When it disappears (source seconds)'),
  mode: z.enum(['overlay', 'fullscreen']).describe('overlay (default) or fullscreen cutaway'),
  fit: z.enum(['cover', 'contain']).describe('fullscreen only (default cover)'),
  background: z.string().describe('fullscreen + contain: colour behind the picture (default near-black)'),
  ken_burns: z.boolean().describe('fullscreen: slow push-in while shown'),
  x: z.number().min(-0.5).max(1.5).describe('overlay: centre x, 0-1'),
  y: z.number().min(-0.5).max(1.5).describe('overlay: centre y, 0-1'),
  w: z.number().min(0.02).max(2).describe('overlay: width, fraction of the frame (or page) width'),
  anchor: z.enum(['screen', 'video']),
  animation: z.enum(['fade', 'slide-up', 'pop', 'zoom', 'none']).describe('Entrance/exit (default fade)'),
  radius: z.number().min(0).max(400).describe('overlay: corner radius px at 1080p'),
  shadow: z.enum(['none', 'soft', 'strong']).describe('overlay: drop shadow'),
  border_width: z.number().min(0).max(60).describe('px at 1080p'),
  border_color: z.string(),
  opacity: z.number().min(0).max(1),
  rotation: z.number().min(-180).max(180).describe('Degrees'),
};
const optionalImageFields = Object.fromEntries(Object.entries(imageFields).map(([k, v]) => [k, v.optional()]));
const imageSourceFields = {
  svg: z.string().optional().describe('SVG markup you write (<svg viewBox="0 0 W H" ...>...</svg>)'),
  name: z.string().optional().describe('Short label shown in the editor list, e.g. "item 2 - exports"'),
  preview: z.boolean().optional().describe('Also return the rendered frame (at preview_time_sec, default ~0.6 s after the start)'),
  preview_time_sec: z.number().min(0).optional(),
  path: z.string().optional().describe('Absolute path of an image file (png, jpg, webp, gif, svg, avif)'),
  url: z.string().optional().describe('http(s) URL of an image, or a data:image/...;base64 URL'),
  asset_id: z.string().optional().describe('A picture already in the project (get_project image_assets)'),
};

// add/update an image; with preview, answer with the rendered frame too
async function imageCall(method, args) {
  const { preview, preview_time_sec, ...params } = args;
  const result = await callEditor(method, await resolveImageSource(params));
  if (!preview) return asText(result);
  const t = preview_time_sec ?? Math.min(result.end_sec, result.start_sec + 0.6);
  const frame = await callEditor('get_frame', { time_sec: t, rendered: true });
  return asImage({ ...frame, image_overlay: result }, `Image ${result.id} at ${frame.time_sec}s`);
}

server.registerTool('add_image', {
  title: 'Add image',
  description: `Places a picture on the video and returns it with its id. ${IMAGE_HELP} Verify with get_frame.`,
  inputSchema: { ...imageSourceFields, ...optionalImageFields, start_sec: imageFields.start_sec, end_sec: imageFields.end_sec },
}, (args) => run(() => imageCall('add_image', args)));

server.registerTool('update_image', {
  title: 'Update image',
  description: `Changes any field of an image by id; pass path / url / asset_id to swap the picture. ${IMAGE_HELP}`,
  inputSchema: {
    id: z.string(), ...imageSourceFields, ...optionalImageFields,
    dx: z.number().min(-2).max(2).optional().describe('overlay: move right (+) / left (-) by this fraction of the frame width'),
    dy: z.number().min(-2).max(2).optional().describe('overlay: move down (+) / up (-) by this fraction of the frame height'),
  },
}, (args) => run(() => imageCall('update_image', args)));

server.registerTool('remove_image', {
  title: 'Remove image',
  description: 'Deletes an image from the video by id. Undoable.',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
}, (args) => run(async () => asText(await callEditor('remove_image', args))));

const SEGMENT_HELP =
  'Ranges are in SOURCE time (the recording, as get_project/get_frame use it; media_id for an imported video). ' +
  'speed 0 removes the stretch; speed 2–16 fast-forwards it (a small "⏩ N×" badge is shown while it plays); ' +
  'speed 0.25–0.9 plays it in slow motion (no badge — use it to linger on a result). It splits the clips on the ' +
  'timeline at the range edges and cuts / re-speeds the pieces inside, wherever that footage plays. Zooms and texts ' +
  'stay in sync automatically. Undo with undo; get_timeline shows the result.';

server.registerTool('find_idle', {
  title: 'Find idle stretches',
  description:
    'Lists stretches with no clicks/typing and a still cursor — usually waiting/loading. Candidates only: ' +
    'look at a contact sheet of each before cutting, the screen may still be changing (then speed it up instead).',
  inputSchema: {
    min_sec: z.number().min(0.5).optional().describe('Shortest stretch to report (default 4)'),
    margin_sec: z.number().min(0).optional().describe('Context kept on each side (default 0.6)'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asText(await callEditor('find_idle', args))));

server.registerTool('add_segment', {
  title: 'Cut or speed up a stretch',
  description: `Removes (speed 0), fast-forwards (speed 2–16) or slows down (speed 0.25–0.9) part of the footage. Undoable. ${SEGMENT_HELP}`,
  inputSchema: {
    start_sec: z.number().min(0),
    end_sec: z.number().min(0),
    speed: z.number().min(0).max(16).describe('0 = cut, 0.25–0.9 = slow motion, otherwise playback speed (e.g. 4, 8)'),
    media_id: z.string().optional().describe('Default the recording'),
  },
}, (args) => run(async () => asText(await callEditor('add_segment', args))));

const CLIP_HELP =
  'The final video is the clips of the video track played in order. Times in_sec/out_sec are SOURCE time of the ' +
  'clip\'s media; at_sec / start_sec / end_sec are PROGRAM time (the final video). speed 0.1–16 (≠1 plays silent), ' +
  'volume 0–2 (1 = as recorded).';

server.registerTool('get_timeline', {
  title: 'Get timeline',
  description: `Lists the clips on the video track, the media bin and the cuts of the recording. ${CLIP_HELP}`,
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, () => run(async () => asText(await callEditor('get_timeline', {}))));

server.registerTool('add_clip', {
  title: 'Add a clip',
  description: `Puts (part of) a media file on the video track: at the end, at index, or at at_sec (splitting the clip there). ${CLIP_HELP}`,
  inputSchema: {
    media_id: z.string(),
    in_sec: z.number().min(0).optional().describe('Default 0'),
    out_sec: z.number().min(0).optional().describe('Default the end of the file'),
    speed: z.number().min(0.1).max(16).optional(),
    volume: z.number().min(0).max(2).optional(),
    index: z.number().int().min(0).optional(),
    at_sec: z.number().min(0).optional().describe('Program time to insert at'),
  },
}, (args) => run(async () => asText(await callEditor('add_clip', args))));

server.registerTool('update_clip', {
  title: 'Update a clip',
  description: `Trims (in_sec/out_sec), changes speed, volume or the transition INTO a clip by id. ${CLIP_HELP} ` +
    'transition: fade (cross-fade, default choice), dip-black, dip-white (flash), slide-left, slide-right, slide-up, ' +
    'wipe, zoom, blur, or "none" for a hard cut. It overlaps the end of the previous clip by transition_sec ' +
    '(0.1–3, default 0.5; capped at half of either clip), so the video gets that much shorter. Sound cross-fades too.',
  inputSchema: {
    id: z.string(),
    in_sec: z.number().min(0).optional(),
    out_sec: z.number().min(0).optional(),
    speed: z.number().min(0.1).max(16).optional(),
    volume: z.number().min(0).max(2).optional(),
    transition: z.string().optional().describe('Transition type into this clip, or "none"'),
    transition_sec: z.number().min(0.1).max(3).optional(),
  },
}, (args) => run(async () => asText(await callEditor('update_clip', args))));

server.registerTool('split_clip', {
  title: 'Split a clip',
  description: 'Splits the clip playing at at_sec (PROGRAM time) in two; returns the new right-hand clip. Undoable.',
  inputSchema: { at_sec: z.number().min(0) },
}, (args) => run(async () => asText(await callEditor('split_clip', args))));

server.registerTool('trim_clip', {
  title: 'Delete before / after a point',
  description:
    'Ripple-trims the clip playing at at_sec (PROGRAM time): side "start" deletes the part of that clip BEFORE ' +
    'at_sec (everything after moves up, so the cut is then at the start of the clip), "end" deletes the part AFTER it. ' +
    'Same as the ⇤ / ⇥ buttons on the playhead. To remove a pause in the middle of a clip: split_clip at ' +
    'its end, then trim_clip side "end" at its start (or use add_segment speed 0 on the source range). Undoable.',
  inputSchema: { at_sec: z.number().min(0), side: z.enum(['start', 'end']) },
}, (args) => run(async () => asText(await callEditor('trim_clip', args))));

server.registerTool('get_waveform', {
  title: 'See the sound (loudness graph)',
  description:
    'Claude cannot hear, so this draws the soundtrack: a loudness bar graph (dBFS, 10 ms resolution) with a time ' +
    'grid, pauses shaded red with their length, and clip boundaries marked — plus the numbers: pauses and sounds ' +
    'with exact start/end (and, in program time, clip_id + source times ready for update_clip / split_clip / ' +
    'trim_clip). Use it to cut on the silence between sentences instead of mid-word, to find dead air, a cough ' +
    'or a click, and to check the levels after an edit. Zoom in for precise cuts: a 4–10 s window shows each ' +
    'syllable; the whole video shows the shape. Cut ~0.1–0.15 s inside a pause, never at its very edge, so words ' +
    'are not clipped. Music / sound-effect clips are listed but not drawn. timebase "program" (default): the final ' +
    'video (audio of its clips); "source": a file (media_id, default the recording), with the parts not in the video greyed.',
  inputSchema: {
    start_sec: z.number().min(0).optional().describe('Default 0'),
    end_sec: z.number().min(0).optional().describe('Default: the end'),
    timebase: z.enum(['program', 'source']).optional().describe('Default "program"'),
    media_id: z.string().optional().describe('With timebase source: which file (default the recording)'),
    silence_db: z.number().min(-80).max(-10).optional().describe('Pause threshold in dBFS; default: automatic from the noise floor'),
    min_pause_sec: z.number().min(0.05).max(5).optional().describe('Shortest pause reported, default 0.25'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asImage(await callEditor('get_waveform', args),
  'Loudness over time. Pauses (red) and sounds are listed below with exact times.')));

server.registerTool('move_clip', {
  title: 'Reorder a clip',
  description: 'Moves a clip to another position (0 = first) on the video track. Undoable.',
  inputSchema: { id: z.string(), index: z.number().int().min(0) },
}, (args) => run(async () => asText(await callEditor('move_clip', args))));

server.registerTool('remove_clip', {
  title: 'Remove a clip',
  description: 'Deletes a clip from the video track; the following clips move up. Undoable.',
  inputSchema: { id: z.string() },
}, (args) => run(async () => asText(await callEditor('remove_clip', args))));

server.registerTool('set_cursor', {
  title: 'Set cursor & click effect',
  description:
    'The cursor and click marks are drawn in post-production on top of the recording, so they can be changed or ' +
    'removed at any time (Chrome also burns the real cursor into the pixels while the mouse moves; cursor_size ' +
    '≥ 40 covers it). cursor: "none", "arrow", "hand" (cartoon white glove), "dot", or ' +
    '"custom" with custom_image — SVG markup you write yourself (e.g. a branded pointer, a cartoon hand) or a ' +
    'data:image URL; set hotspot_x/hotspot_y (0–1 of the image) to the pointer tip. click_effect: "none", ' +
    '"ripple", "pulse", "burst". Sizes are px at 1080p and follow the zoom. Per-click on/off: update_events ' +
    'click_effect. Undoable. Use get_frame to check the result.',
  inputSchema: {
    cursor: z.enum(['none', 'arrow', 'hand', 'dot', 'custom']).optional(),
    cursor_size: z.number().min(8).max(300).optional(),
    cursor_color: z.string().optional().describe('Arrow body / dot fill'),
    custom_image: z.string().nullable().optional().describe('<svg …> markup or data:image/… URL; null removes it'),
    hotspot_x: z.number().min(0).max(1).optional(),
    hotspot_y: z.number().min(0).max(1).optional(),
    click_effect: z.enum(['none', 'ripple', 'pulse', 'burst']).optional(),
    effect_color: z.string().optional(),
    effect_size: z.number().min(10).max(400).optional(),
    press_animation: z.boolean().optional().describe('Cursor squashes briefly on each click'),
  },
}, (args) => run(async () => asText(await callEditor('set_cursor', args))));

server.registerTool('undo', {
  title: 'Undo',
  description: 'Reverts the last edit (yours or the user\'s) in the editor.',
  inputSchema: {},
}, () => run(async () => asText(await callEditor('undo'))));

server.registerTool('export_video', {
  title: 'Export video',
  description:
    'Starts rendering the final MP4 in the editor (frame-exact offline render at 60 fps; falls back to ' +
    'real-time recording if the browser cannot). The file is downloaded by Chrome when done. Keep the editor ' +
    'tab open. Only do this when the user asks. formats: export several output formats one after another (one ' +
    'MP4 each, named by format), each with its own text layout and mode; omit to export the current format. ' +
    'subtitles_srt: also download the subtitles as an .srt file (timed to the exported video, after cuts).',
  inputSchema: {
    formats: z.array(z.enum(['source', '16:9', '9:16', '1:1', '4:5'])).max(5).optional(),
    subtitles_srt: z.boolean().optional(),
  },
}, (args) => run(async () => asText(await callEditor('export_video', args))));

// --- Subtitles ---

const SUBTITLE_HELP =
  'Cue times are SOURCE time (like every other edit), so cuts and speed-ups keep them in sync. ' +
  'get_project lists the cues (id, start_sec, end_sec, text) and the style.';

const cueSchema = z.object({
  start_sec: z.number().min(0),
  end_sec: z.number().min(0),
  text: z.string().describe('One or two short lines; ≤ 42 characters reads best'),
  words: z.array(z.object({ text: z.string(), start_sec: z.number(), end_sec: z.number() })).optional()
    .describe('Optional word timings (for the spoken-word highlight)'),
});

const SILENT_PEAK = 0.003;
const r3 = v => Math.round(v * 1000) / 1000;

server.registerTool('transcribe', {
  title: 'Transcribe speech into subtitles',
  description:
    'Transcribes the video\'s speech locally (Whisper on this machine; nothing is uploaded) and, by default, ' +
    'replaces the subtitle track (or only the cues inside start_sec–end_sec) with word-timed cues. Returns the ' +
    'cues so you can proofread them and fix names, numbers and punctuation with update_subtitles. The first run ' +
    'downloads the model (base ≈ 80 MB, small ≈ 250 MB); a minute of audio takes roughly 20–60 s on the CPU. ' +
    SUBTITLE_HELP,
  inputSchema: {
    language: z.string().optional().describe('Spoken language, e.g. "es", "en", "spanish". Omit to auto-detect'),
    model: z.enum(['tiny', 'base', 'small']).optional().describe('Default "small" (best); "base" is ~2× faster'),
    start_sec: z.number().min(0).optional().describe('Only this part of the video (source time)'),
    end_sec: z.number().min(0).optional(),
    max_chars: z.number().int().min(16).max(90).optional().describe('Longest cue, default 42 (use ~28 for big social captions)'),
    apply: z.boolean().optional().describe('Default true: put the cues on the track. false = only return them'),
  },
}, (args) => run(async () => {
  const a = await callEditor('get_audio_pcm', { start_sec: args.start_sec ?? 0, end_sec: args.end_sec });
  if (a.peak < SILENT_PEAK) return asText({ cues: [], note: 'The audio is silent in that range: there is no speech to transcribe.' });
  const pcm = pcm16ToFloat32(Buffer.from(a.pcm16_base64, 'base64'));
  const t0 = Date.now();
  const { text, words } = await transcribePcm(pcm, { model: args.model || 'small', language: args.language || null });
  const shift = w => ({ ...w, start: w.start + a.start_sec, end: w.end + a.start_sec });
  const cues = wordsToCues(words.map(shift), { maxChars: args.max_chars || 42 });
  const seconds = Math.round((Date.now() - t0) / 100) / 10;
  if (!cues.length) return asText({ cues: [], text, note: 'No speech recognised.' });
  if (args.apply === false) {
    return asText({ seconds, text, cues: cues.map(c => ({ start_sec: r3(c.start), end_sec: r3(c.end), text: c.text })) });
  }
  const ranged = args.start_sec !== undefined || args.end_sec !== undefined;
  const result = await callEditor('set_subtitles', {
    cues: cues.map(c => ({
      start_sec: r3(c.start), end_sec: r3(c.end), text: c.text,
      words: c.words.map(w => ({ text: w.text, start_sec: r3(w.start), end_sec: r3(w.end) })),
    })),
    ...(ranged && { from_sec: a.start_sec, to_sec: a.end_sec }),
  });
  return asText({
    seconds, applied: true, cues: result.cues, style: result.style,
    next: 'Proofread every cue (names, numbers, punctuation) and fix them with update_subtitles; then check 2–3 rendered frames.',
  });
}));

server.registerTool('get_transcript', {
  title: 'Get spoken words with times',
  description:
    'Every word of the subtitle track with its start/end time (source seconds), plus the cues. Use it to time ' +
    'images / texts to the moment something is said (e.g. one card per item of a spoken list, appearing as each ' +
    'item is named). Run transcribe first if there are no subtitles; if the user does not want subtitles on ' +
    'screen, hide them afterwards with set_subtitle_style enabled=false (the words stay available).',
  inputSchema: {
    from_sec: z.number().min(0).optional(),
    to_sec: z.number().min(0).optional(),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => asText(await callEditor('get_transcript', args))));

server.registerTool('get_audio', {
  title: 'Listen to the audio',
  description:
    'Returns a stretch of the soundtrack as audio (16 kHz mono WAV) for models that can listen. Claude cannot ' +
    'hear audio — use get_waveform (see the sound) or transcribe (the words) instead. Max 120 s per call.',
  inputSchema: {
    start_sec: z.number().min(0).optional().describe('Default 0'),
    end_sec: z.number().min(0).optional().describe('Default start + 120 s'),
  },
  annotations: { readOnlyHint: true },
}, (args) => run(async () => {
  const start = args.start_sec ?? 0;
  const end = Math.min(args.end_sec ?? start + 120, start + 120);
  const a = await callEditor('get_audio_pcm', { start_sec: start, end_sec: end });
  const wav = pcm16ToWav(Buffer.from(a.pcm16_base64, 'base64'), a.sample_rate);
  return {
    content: [
      { type: 'audio', data: wav.toString('base64'), mimeType: 'audio/wav' },
      { type: 'text', text: JSON.stringify({ start_sec: a.start_sec, end_sec: a.end_sec, silent: a.peak < SILENT_PEAK }) },
    ],
  };
}));

server.registerTool('set_subtitles', {
  title: 'Write subtitles',
  description:
    'Replaces the whole subtitle track with these cues — or, with from_sec/to_sec, only the cues in that range. ' +
    'Use it to write subtitles yourself (no speech, or another transcript); after transcribe use update_subtitles. ' +
    `Undoable. ${SUBTITLE_HELP}`,
  inputSchema: {
    cues: z.array(cueSchema).max(2000),
    from_sec: z.number().min(0).optional(),
    to_sec: z.number().min(0).optional(),
  },
}, (args) => run(async () => asText(await callEditor('set_subtitles', args))));

server.registerTool('update_subtitles', {
  title: 'Fix subtitles',
  description:
    'Edits cues by id (text and/or times) and removes others, in one undo step. Editing the text keeps the ' +
    `spoken-word highlight in sync. ${SUBTITLE_HELP}`,
  inputSchema: {
    updates: z.array(z.object({
      id: z.string(),
      text: z.string().optional(),
      start_sec: z.number().min(0).optional(),
      end_sec: z.number().min(0).optional(),
    })).optional(),
    remove: z.array(z.string()).optional().describe('Cue ids to delete'),
  },
}, (args) => run(async () => asText(await callEditor('update_subtitles', args))));

server.registerTool('set_subtitle_style', {
  title: 'Subtitle look',
  description:
    'One look for every cue. preset: "box" (light text on a translucent dark box — demos, tutorials), "clean" ' +
    '(white text, soft outline, no box), "social" (big bold text, the spoken word highlighted — TikTok / Reels). ' +
    'The other fields override the preset (null restores it). They sit just above the bottom edge — or above ' +
    'the 9:16 safe zone — unless y is set. enabled=false hides them and keeps them out of the export. Undoable.',
  inputSchema: {
    preset: z.enum(['box', 'clean', 'social']).optional(),
    enabled: z.boolean().optional(),
    y: z.number().min(0).max(1).nullable().optional().describe('Block centre, 0–1 of the frame height; null = automatic'),
    size: z.number().min(0.4).max(3).optional().describe('Multiplier, 1 = preset size'),
    font_family: z.string().nullable().optional().describe('Google Fonts family'),
    font_weight: z.number().int().min(100).max(900).nullable().optional(),
    text_color: color.nullable().optional(),
    highlight_color: color.nullable().optional().describe('Colour of the word being spoken'),
    background: z.string().nullable().optional().describe('Box colour, "transparent" for none'),
    uppercase: z.boolean().optional(),
    highlight: z.boolean().nullable().optional().describe('Highlight the spoken word (default on for "social")'),
    max_width: z.number().min(0.3).max(1).nullable().optional().describe('Wrap width, fraction of frame width'),
  },
}, (args) => run(async () => asText(await callEditor('set_subtitle_style', args))));

// --- Open a video file ---

const VIDEO_MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska' };
const AUDIO_MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac' };
const OPEN_VIDEO_MAX_MB = 400;

server.registerTool('open_video', {
  title: 'Open a video file',
  description:
    'Loads any video file from this computer into the editor instead of the current clip (e.g. an already edited ' +
    'video, to add subtitles, texts, cuts or a vertical version). The current edits are replaced. The editor ' +
    `reloads; call get_project a few seconds later. MP4 (H.264) and WebM work best. Max ${OPEN_VIDEO_MAX_MB} MB.`,
  inputSchema: { path: z.string().describe('Absolute path of the video file') },
  annotations: { destructiveHint: true },
}, (args) => run(async () => {
  const file = path.resolve(args.path);
  const mime = VIDEO_MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new Error(`Unsupported file type "${path.extname(file)}"; use ${Object.keys(VIDEO_MIME).join(', ')}`);
  const { size } = await fs.stat(file);
  if (size > OPEN_VIDEO_MAX_MB * 1e6) throw new Error(`The file is ${Math.round(size / 1e6)} MB; the limit is ${OPEN_VIDEO_MAX_MB} MB.`);
  const data = (await fs.readFile(file)).toString('base64');
  return asText(await callEditor('open_video', { data, mime, name: path.basename(file) }));
}));

const PROJECT_CHUNK = 8 * 1024 * 1024;

server.registerTool('save_project', {
  title: 'Save the edit as a project file',
  description:
    'Saves the whole edit — clips, cuts, texts, zooms, subtitles, sounds, effects — together with the footage it ' +
    'uses (recording, imported videos and sounds, pictures) into one .mcrproj file, so the user (or you) can open ' +
    'it later with open_project or the Open… button in the editor and keep editing. This is NOT an export: use ' +
    'export_video for the finished video. Save before risky changes or when the user wants to keep a version.',
  inputSchema: { path: z.string().describe('Absolute path of the .mcrproj file to write (the extension is added if missing)') },
}, (args) => run(async () => {
  let file = path.resolve(args.path);
  if (!/\.mcrproj$/i.test(file)) file += '.mcrproj';
  const { size } = await callEditor('project_bundle_prepare', {});
  const tmp = `${file}.part`;
  const fh = await fs.open(tmp, 'w');
  try {
    for (let offset = 0; offset < size; offset += PROJECT_CHUNK) {
      const { data } = await callEditor('project_bundle_chunk', { offset, length: PROJECT_CHUNK });
      await fh.write(Buffer.from(data, 'base64'));
    }
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
  await callEditor('project_bundle_saved', { name: path.basename(file), path: file });
  return asText({ saved: file, size_mb: Math.round(size / 1e5) / 10 });
}));

server.registerTool('open_project', {
  title: 'Open a project file',
  description:
    'Opens a .mcrproj project saved earlier (by save_project or the Save project button in the editor) and replaces ' +
    'the current edit with it. The editor reloads; call get_project a few seconds later.',
  inputSchema: { path: z.string().describe('Absolute path of the .mcrproj file') },
  annotations: { destructiveHint: true },
}, (args) => run(async () => {
  const file = path.resolve(args.path);
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const buf = Buffer.alloc(Math.min(PROJECT_CHUNK, size));
    for (let offset = 0, index = 0; offset < size; offset += PROJECT_CHUNK, index++) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(PROJECT_CHUNK, size - offset), offset);
      await callEditor('project_upload_chunk', { index, data: buf.subarray(0, bytesRead).toString('base64') });
    }
  } finally {
    await fh.close();
  }
  return asText(await callEditor('project_upload_open', { name: path.basename(file) }));
}));

server.registerTool('import_media', {
  title: 'Import a video or sound into the media bin',
  description:
    'Adds a video or a sound file (music, voice-over, sound effect: mp3, wav, m4a, ogg, flac) from this computer to ' +
    'the project\'s media bin (the current edit is kept), optionally straight onto the timeline: a video as a clip ' +
    '(at the end, or at at_sec program time), a sound on the audio track at at_sec (default 0). Returns its media id. ' +
    `Max ${OPEN_VIDEO_MAX_MB} MB.`,
  inputSchema: {
    path: z.string().describe('Absolute path of the video file'),
    add_to_timeline: z.boolean().optional(),
    at_sec: z.number().min(0).optional(),
  },
}, (args) => run(async () => {
  const file = path.resolve(args.path);
  const ext = path.extname(file).toLowerCase();
  const mime = VIDEO_MIME[ext] || AUDIO_MIME[ext];
  if (!mime) throw new Error(`Unsupported file type "${ext}"; use ${[...Object.keys(VIDEO_MIME), ...Object.keys(AUDIO_MIME)].join(', ')}`);
  const { size } = await fs.stat(file);
  if (size > OPEN_VIDEO_MAX_MB * 1e6) throw new Error(`The file is ${Math.round(size / 1e6)} MB; the limit is ${OPEN_VIDEO_MAX_MB} MB.`);
  const data = (await fs.readFile(file)).toString('base64');
  return asText(await callEditor('import_media', {
    data, mime, name: path.basename(file), add_to_timeline: args.add_to_timeline, at_sec: args.at_sec,
  }));
}));

const AUDIO_CLIP_HELP =
  'Sounds on the audio track are in PROGRAM time (the final video): start_sec is where it begins in the final ' +
  'video and does not move when video clips are edited. in_sec/out_sec pick the part of the file. volume 0–2; ' +
  'fades in seconds. Overlapping sounds are mixed. Music bed: start 0, volume 0.15–0.3 under speech, fades 1–2 s. ' +
  'Sound effects: short, at the moment of the action (a click, a transition).';

const audioClipFields = {
  start_sec: z.number().min(0).optional(),
  in_sec: z.number().min(0).optional(),
  out_sec: z.number().min(0).optional(),
  volume: z.number().min(0).max(2).optional(),
  fade_in_sec: z.number().min(0).max(30).optional(),
  fade_out_sec: z.number().min(0).max(30).optional(),
};

server.registerTool('add_audio_clip', {
  title: 'Add music / a sound',
  description: `Puts a sound from the media bin (or the sound of a video) on the audio track. Undoable. ${AUDIO_CLIP_HELP}`,
  inputSchema: { media_id: z.string(), ...audioClipFields },
}, (args) => run(async () => asText(await callEditor('add_audio_clip', args))));

server.registerTool('update_audio_clip', {
  title: 'Update a sound',
  description: `Moves, trims, changes the volume or fades of a sound by id. ${AUDIO_CLIP_HELP}`,
  inputSchema: { id: z.string(), ...audioClipFields },
}, (args) => run(async () => asText(await callEditor('update_audio_clip', args))));

server.registerTool('remove_audio_clip', {
  title: 'Remove a sound',
  description: 'Deletes a sound from the audio track. Undoable.',
  inputSchema: { id: z.string() },
}, (args) => run(async () => asText(await callEditor('remove_audio_clip', args))));

server.registerTool('remove_media', {
  title: 'Remove a video from the media bin',
  description: 'Removes an imported video that no clip uses from the media bin.',
  inputSchema: { id: z.string() },
}, (args) => run(async () => asText(await callEditor('remove_media', args))));

// --- FX: create transitions, effects and sounds (JSON recipes) ---

const EXPR_HELP =
  'Any number may be an EXPRESSION string: + - * / % ^, comparisons, a ? b : c, PI, and sin cos tan abs min max ' +
  'floor ceil round sqrt pow exp log clamp(x,a,b) lerp(a,b,t) step(e,x) smoothstep(a,b,x) ease easeIn easeOut ' +
  'back (overshoot) noise(x) (smooth −1…1) rand(x) (hash 0…1) tri(x) square(x). No other code runs.';

const LAYER_HELP =
  'layers: drawn in order, each { src, x, y (px), scale, sx, sy, rotate (deg), ax, ay (anchor 0–1), opacity, ' +
  'blend (normal multiply screen overlay soft-light hard-light lighten darken color-dodge difference add), ' +
  'filter { blur px, brightness, contrast, saturate, grayscale, sepia, hue deg, invert }, ' +
  'mask { shape: circle (cx, cy, r: 1 = covers the frame) | rect (x, y, w, h fractions) | diamond (cx, cy, r) | ' +
  'wipe (angle deg, progress 0–1) | bars (count, progress, angle 0/90), invert } }. ' +
  'Sources: color { color }, gradient { type linear|radial, colors: [css colours], angle | cx, cy, r }, ' +
  'rect { color, left, top, w, h fractions }, vignette { amount }, grain { amount }, scanlines { spacing }.';

server.registerTool('list_fx', {
  title: 'List effects, transitions and sounds',
  description: 'Lists every transition, effect and sound recipe available (built in and made by you before — they ' +
    'persist across projects), and the effects placed on the Effects track.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, () => run(async () => asText(await callEditor('list_fx', {}))));

server.registerTool('create_transition', {
  title: 'Create a transition',
  description:
    'Defines a new transition look from a JSON recipe and returns a preview image (two frames of the project ' +
    'run through it at 6 steps). Saved to the library (reusable in every project) and shown to the user with ✨. ' +
    'Sources "a" (outgoing clip) and "b" (incoming); variables k (eased progress 0→1), W, H (px). ' +
    `${LAYER_HELP} ${EXPR_HELP} ` +
    'Example — circle reveal: [{"src":"a"},{"src":"b","mask":{"shape":"circle","r":"k*1.05"}}]. ' +
    'Example — push with blur: [{"src":"a","x":"-k*W","filter":{"blur":"k*12"}},{"src":"b","x":"(1-k)*W"}]. ' +
    'Check the preview: k=0 must look like the outgoing clip and k=1 like the incoming one. Same name = update.',
  inputSchema: {
    name: z.string().describe('Short id, e.g. "glitch-cut"'),
    label: z.string().optional(),
    desc: z.string().optional().describe('When to use it (shown to the user)'),
    icon: z.string().max(4).optional(),
    layers: z.array(z.record(z.string(), z.any())).min(1).max(12),
  },
}, (args) => run(async () => asImage(await callEditor('create_transition', args), `Transition ${args.name}`)));

server.registerTool('create_effect', {
  title: 'Create a video effect',
  description:
    'Defines a new effect / look for the Effects track from a JSON recipe and returns a preview (the frame at the ' +
    'playhead, untouched and at three moments). Saved to the library and shown to the user with ✨. ' +
    'Source "frame" is what the video shows at that moment (texts included); include it as a layer to transform / ' +
    'filter it, or leave it out to draw on top. Variables: t (s since the effect started), d (its length), u = t/d, ' +
    'k (intensity × fade in/out, 0–2), n (frame number), W, H, plus your params. ' +
    'mix "alpha" (default): the result is blended with the original by k, so a look never needs k; mix "none": you ' +
    'use k yourself (motion like shake / zoom, which would ghost if blended). Extra sources: rgbsplit { amount px, ' +
    `angle }, pixelate { size px }. ${LAYER_HELP} ${EXPR_HELP} ` +
    'Example — teal & orange grade: [{"src":"frame","filter":{"contrast":1.1,"saturate":1.15}},' +
    '{"src":"gradient","colors":["rgba(0,140,160,0.18)","rgba(255,140,40,0.14)"],"angle":90,"blend":"soft-light"}]. ' +
    'Same name = update. Keep looks subtle for product demos.',
  inputSchema: {
    name: z.string(),
    label: z.string().optional(),
    desc: z.string().optional(),
    icon: z.string().max(4).optional(),
    mix: z.enum(['alpha', 'none']).optional(),
    params: z.record(z.string(), z.number()).optional().describe('Tunable numbers with defaults, usable as variables'),
    layers: z.array(z.record(z.string(), z.any())).min(1).max(12),
  },
}, (args) => run(async () => asImage(await callEditor('create_effect', args), `Effect ${args.name}`)));

server.registerTool('create_sound', {
  title: 'Create a sound effect',
  description:
    'Synthesises a sound into the media bin (a WAV, optionally straight onto the audio track) and returns a picture ' +
    'of it (waveform + spectrogram) and its levels. Either preset (whoosh, riser, click, pop, ding, success, impact, ' +
    'typing, notify, or one you made — see list_fx) with optional length_scale, or a recipe: duration (s ≤ 30), ' +
    'voices: [{ type: sine|square|sawtooth|triangle|noise, color: white|pink|brown (noise), start, end (s), ' +
    'freq (Hz), detune (cents), gain, pan (−1…1), filter: { type: lowpass|highpass|bandpass|notch|peaking, freq, q, ' +
    'gain } }], reverb: { seconds, mix }, gain. Each value: a number, an expression of t (s into the voice), ' +
    `u (0→1) and d, or automation points [[seconds, value], …]. ${EXPR_HELP} ` +
    'Example — whoosh: {"duration":0.7,"voices":[{"type":"noise","color":"pink","gain":[[0,0],[0.3,1],[0.7,0]],' +
    '"filter":{"type":"bandpass","freq":[[0,300],[0.32,2600],[0.7,450]],"q":1.4}}]}. ' +
    'The result is normalised to −1 dBFS: set loudness with the audio clip volume (sound effects 0.3–0.7 under ' +
    'speech). Recipes are saved to the library by name.',
  inputSchema: {
    name: z.string().optional().describe('Name for a new recipe (required with voices)'),
    preset: z.string().optional(),
    length_scale: z.number().min(0.25).max(4).optional().describe('With preset: stretch it'),
    label: z.string().optional(),
    desc: z.string().optional(),
    duration: z.number().min(0.02).max(30).optional(),
    voices: z.array(z.record(z.string(), z.any())).max(16).optional(),
    reverb: z.object({ seconds: z.number().min(0.1).max(4), mix: z.number().min(0).max(1) }).optional(),
    gain: z.number().min(0).max(4).optional(),
    normalize: z.boolean().optional(),
    add_to_timeline: z.boolean().optional(),
    at_sec: z.number().min(0).optional().describe('Program time for add_to_timeline (default the playhead)'),
    volume: z.number().min(0).max(2).optional(),
  },
}, (args) => run(async () => asImage(await callEditor('create_sound', args), `Sound ${args.name || args.preset}`)));

const effectFields = {
  effect: z.string().describe('Effect name (list_fx): bw, warm, cool, punch, vignette, grain, focus, shake, glitch, pulse, leak, flash, cinema, pixelate, or yours'),
  start_sec: z.number().min(0).describe('PROGRAM time (final video)'),
  end_sec: z.number().min(0),
  intensity: z.number().min(0).max(2).optional().describe('Default 1'),
  fade_in_sec: z.number().min(0).max(10).optional(),
  fade_out_sec: z.number().min(0).max(10).optional(),
  params: z.record(z.string(), z.number()).optional(),
};

server.registerTool('add_effect', {
  title: 'Add an effect to the video',
  description: 'Places an effect on the Effects track over a stretch of the FINAL video (program time; it does not ' +
    'move when clips are edited). Effects stack in order. Use looks sparingly: one grade for the whole video, ' +
    'motion effects (shake, glitch, flash, pulse) for a second or two at a key moment. Undoable.',
  inputSchema: effectFields,
}, (args) => run(async () => asText(await callEditor('add_effect', args))));

server.registerTool('update_effect', {
  title: 'Update an effect',
  description: 'Changes an effect on the Effects track by id (time range, intensity, fades, params, or the effect).',
  inputSchema: { id: z.string(), ...Object.fromEntries(Object.entries(effectFields).map(([k, v]) => [k, v.optional()])) },
}, (args) => run(async () => asText(await callEditor('update_effect', args))));

server.registerTool('remove_effect', {
  title: 'Remove an effect',
  description: 'Deletes an effect from the Effects track. Undoable.',
  inputSchema: { id: z.string() },
}, (args) => run(async () => asText(await callEditor('remove_effect', args))));

server.registerTool('delete_fx', {
  title: 'Delete a recipe from the library',
  description: 'Deletes a transition, effect or sound recipe you created (built-ins cannot be deleted).',
  inputSchema: { kind: z.enum(['transition', 'effect', 'sound']), name: z.string() },
}, (args) => run(async () => asText(await callEditor('delete_fx', args))));

// --- Prompts (slash commands in Claude Code) ---

server.registerPrompt('polish', {
  title: 'Polish the clip',
  description: 'Review the open clip and turn it into a finished marketing video',
  argsSchema: {
    goal: z.string().optional().describe('What the video is for / the message (optional)'),
    style: z.string().optional().describe('Brand or style notes: colours, tone, length (optional)'),
  },
}, ({ goal, style }) => ({
  messages: [{
    role: 'user',
    content: {
      type: 'text',
      text:
        'Polish the clip that is open in the Clip Editor into a finished marketing video, following your director ' +
        'guide: analyse it, tighten the pacing (cut/speed up dead time), keep zooms only on the key actions, add ' +
        'a short opening title, step callouts and a closing line, set a consistent look, frame and cursor, then ' +
        'verify with rendered frames and fix what looks off. Do not export.' +
        (goal ? `\nGoal / message: ${goal}` : '') +
        (style ? `\nStyle notes: ${style}` : '') +
        '\nFinish with a short summary of what you changed.',
    },
  }],
}));

server.registerPrompt('social', {
  title: 'Vertical cut for TikTok / Reels',
  description: 'Turn the open clip into a vertical (9:16) marketing video for TikTok, Instagram Reels or Shorts',
  argsSchema: {
    goal: z.string().optional().describe('The one message / outcome to sell (optional)'),
    style: z.string().optional().describe('Brand or style notes (optional)'),
  },
}, ({ goal, style }) => ({
  messages: [{
    role: 'user',
    content: {
      type: 'text',
      text:
        'Make a vertical 9:16 cut of the clip open in the Clip Editor for TikTok / Instagram Reels, following the ' +
        'SOCIAL / VERTICAL part of your director guide: pick the layout (window, crop or fit) from what the clip ' +
        'shows, tighten the pacing without rushing the actions, add an outcome headline visible from 0 s, short step ' +
        'labels and a closing CTA sized for a phone, keep everything inside the safe zone, then verify with rendered ' +
        'frames (safe_zones=true) and fix what looks off. The horizontal layout must stay intact. Do not export.' +
        (goal ? `\nGoal / message: ${goal}` : '') +
        (style ? `\nStyle notes: ${style}` : '') +
        '\nFinish with a short summary of what you changed.',
    },
  }],
}));

// --- Start ---

startBridge();
await server.connect(new StdioServerTransport());
log('MCP server ready');
