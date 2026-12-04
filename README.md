# Marketing Clip Recorder

A Chrome extension for recording browser tabs with automatic smooth zoom effects on every click — perfect for creating polished product demos and marketing videos without any post-production effort.

---

## Preview

> **Popup — start/stop recording**

<img width="359" height="249" alt="image" src="https://github.com/user-attachments/assets/2f74ef6c-7a75-4a18-95f4-0208fb25d1a7" />


> **Clip Editor — timeline & zoom controls**

<img width="1916" height="990" alt="image" src="https://github.com/user-attachments/assets/3a031412-361c-4eb2-864f-39ac2b1124e3" />


---

## Features

- **One-click tab recording** — captures the active tab's video and audio via Chrome's `tabCapture` API.
- **Hands-free shortcut** — `Alt + S` starts and stops recording from any tab, no popup needed (rebind it at `chrome://extensions/shortcuts`).
- **3-2-1 countdown** — shown on the toolbar badge, so it never ends up in the video.
- **Automatic click & typing detection** — every click and every text field you type in is logged with its exact position, aligned to the first recorded frame. Works across page navigations and inside iframes.
- **Automatic camera** — the editor zooms on each event, joins nearby events into one continuous shot (no bouncing in and out), and smoothly pans to follow the cursor while zoomed.
- **Cursor & click effects in post** — nothing is drawn on the page while recording. In the editor pick a cursor
  (arrow, cartoon glove, dot, or your own image/SVG) and a click effect (ripple, pulse, burst) with any colour and
  size, or turn them off — globally or per click.
- **Built-in clip editor** — interactive timeline with per-click zoom settings (intensity, ease-in duration, hold time, ease-out duration, and time offset).
- **Global defaults** — set zoom parameters once and apply them to all clicks at once; they're remembered for next time.
- **Video export** — renders the final clip frame by frame at 60 fps (WebCodecs, faster than real time, no dropped frames) with all zoom effects baked in and downloads it as MP4.
- **Auto-export** — optional: the finished clip downloads as soon as the editor opens, with zero clicks.

---

## How it works

```
Recording tab  →  tabCapture stream  →  Offscreen document (MediaRecorder)
                                                  ↓
                              content.js logs click events (x, y, timestamp)
                                                  ↓
                              Editor tab opens when recording finishes
                                                  ↓
                    Canvas renders video + zoom animations frame by frame
                                                  ↓
                                      Exported video file downloaded
```

---

## Installation

This extension is not published on the Chrome Web Store. Install it as an unpacked extension:

1. Clone or download this repository.
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the project folder.
5. The extension icon will appear in your toolbar.

---

## Usage

1. Navigate to the browser tab you want to record.
2. Press `Alt + S` (or click the extension icon → **Record**). The badge counts down 3-2-1, then shows **REC**.
3. Interact with the page naturally — click, type, navigate between pages.
4. Press `Alt + S` again to stop.
5. The **Clip Editor** opens automatically in a new tab. With **Export automatically** enabled, the video downloads on its own.
6. Optionally fine-tune: disable events, adjust per-event zoom, toggle **Follow** cursor, or change **Merge** (how close two events must be to share one zoom).
7. Use **Preview** (or `Space`) to play back the result, then **Export video** to download the final file.

---

## Floating texts

Open the **Texts** tab and pick a style: *Title*, *Caption*, *Lower third*, *Callout* (small tag pointing at
something), *Highlight* (thin outline around an element) or *Plain text*. The defaults aim for an editorial product-
video look — flat neutral cards, medium weights, the accent colour used sparingly, short fade/slide motion — and
*Plain text* switches between dark and white ink to read on whatever is behind it. Choose colours from the swatches and an
animation with one click; sizes, timing, font, border and shadow are under **More options**. A text can be **fixed on
screen** or **follow the zoom**. Drag a selected text on the preview to place it, drag its bar on the timeline to
retime it. `Ctrl + Z` undoes any edit. Edits are saved automatically and survive reopening the editor.

The **Zooms** tab works the same way: one-click zoom style (*Subtle*, *Normal*, *Punchy*), a switch per event, and all
the numbers tucked under **Advanced**.

The **Cursor** tab draws the pointer and the click marks over the video: *None*, *Arrow*, *Glove*, *Dot* or *Custom*
(upload a PNG/SVG), plus a click effect and its colour. Each click's effect can be switched off in the Zooms tab.
Note that Chrome burns the real system cursor into tab recordings whenever the mouse moves, and no Chrome API can turn
that off; keep the drawn cursor at least as large as the real one so it covers it.

## Effects, transitions and sounds — built in or made by Claude

The **FX** tab puts everything a click away:

- **Effects** (*Black & white*, *Warm*, *Cool*, *Contrast punch*, *Vignette*, *Film grain*, *Soft focus*, *Camera
  shake*, *Glitch*, *Zoom pulse*, *Light leak*, *Flash*, *Cinema bars*, *Pixelate*) go on the **Effects** row of the
  timeline over any stretch of the final video: drag them, stretch their edges, drag the yellow dots to fade them,
  set their intensity in the FX tab.
- **Transitions** apply to the selected clip (or the cut nearest the playhead); besides the ones above there are
  *Iris*, *Spin* and *Blinds*.
- **Sounds** — whoosh, riser, click, pop, ding, success, impact, typing, notification — are synthesised on the spot
  (any length) and dropped on the audio track at the playhead.

Ask Claude for anything that is missing ("a glitchy transition for the reveal", "a warm 16 mm look", "a soft
laser zap"): it designs it as a JSON recipe — layers with masks, blend modes, filters and transforms driven by math
expressions, or a synth patch of oscillators, noise, filters and envelopes — checks the preview it gets back
(frames for looks, a waveform + spectrogram for sounds) and saves it. What Claude makes appears in the FX tab with ✨
and stays available for every future video. Recipes are data, not code: nothing Claude writes is executed.

## Your guidelines for Claude

Press **📋 Claude guidelines** in the editor toolbar and paste the path of a `.md` file, or of a folder of `.md`
files, on your computer: how you want your videos edited — brand colours and fonts, tone of the copy, pacing, target
length, formats, music, what to avoid. Claude receives them every time it opens the project (`get_project`) and
follows them over its built-in defaults. You can also tell Claude where they are and it saves the path itself
(`set_guidelines_path`). Without an editor setting, the `MCR_GUIDELINES` environment variable of the MCP server is used.

## Saving the edit (project files)

The editor keeps your current edit automatically while you work, but only one, and opening another video
replaces it. To keep an edit, **💾 Save project** (Ctrl+S) writes a `.mcrproj` file. The file holds every change
(clips, cuts, texts, zooms, subtitles, sounds, effects) **and** the footage it uses: the recording, imported videos
and sounds, and pictures. You can close the editor, open another video, or move the file to another computer, then
reopen it with **Open…** (or drop it on the editor) and carry on where you left off. It is not a video: **Export**
renders that.

- Ctrl+S saves back into the same file; **Ctrl+Shift+S** saves a copy under a new name (for example, to keep
  versions).
- Next to the button you see the file name; a **•** means there are changes not saved to it yet.
- Claude can do the same with `save_project` / `open_project` and a path on this computer.

## Timeline, clips and media

The final video is a **sequence of clips** on the video track of the timeline. A clip plays a stretch of one video
— the recording or any video imported into the **Media** tab — at its own speed and volume. Claude and you edit the
same timeline: Claude through its tools, you by hand.

The timeline has one row per kind of thing — **Text**, **Images**, **Subtitles**, **Camera** (zooms and director
shots) and **Video** — with a ruler, a playhead, a filmstrip on every clip and a zoom control (Ctrl + wheel, the
slider, or **Fit**). The **+** on each row adds one at the playhead.

- **Import videos**: *Media → Import videos…*, or drop files on the editor (they go to the bin) or straight onto the
  timeline (they are inserted where you drop them). Drag a media card onto the video track, or use *+ End* /
  *+ At playhead*.
- **Cut**: put the playhead where you want and press **S** (or *✂ Split*), select the piece and press **Delete**.
  Drag a clip's left or right edge to trim it; the clips after it move up.
- **Cut at the playhead**: the playhead carries three buttons — **⇤** deletes the part of the clip *before* it
  (**Q**), **✂** splits there (**S**), **⇥** deletes the part *after* it (**W**). With a sound selected on the audio
  row they act on that sound.
- **See the sound**: every clip shows its audio as a strip of bars along its bottom edge, so you can put a cut in the
  gap between two sentences.
- **Reorder**: drag a clip along the track; a blue line shows where it will land.
- **Speed and volume**: the *Speed* list and the volume slider in the timeline toolbar act on the selected clip (or
  the one under the playhead); the **Clips** tab has the same controls per clip. Sped-up or slowed-down clips are
  silent; volume goes up to 200 %.
- **Right-click** a clip for split here, duplicate, mute, speed and delete. **Snap** makes edges stick to the
  playhead and to other clips. **?** lists the keyboard shortcuts (Space, S, Delete, Ctrl+D, ← →, Home/End, + −, 0,
  Ctrl+Z / Ctrl+Shift+Z).
- Bars on the other rows move by dragging them and change length by dragging their edges. On the Camera row, drag a
  zoom to shift it, its edges to change the zoom-in / zoom-out time, its dot to move the click; double-click turns it
  on or off.

- **Claude and the sound**: Claude cannot hear, so `get_waveform` gives it a loudness graph (10 ms resolution, time
  grid, clip boundaries) with every pause shaded and listed with exact times. It uses it to cut inside pauses instead
  of mid-word, and `trim_clip` does the same as the ⇤ / ⇥ buttons.

- **Transitions**: hover a cut on the video track and press its **+** for a cross-fade, then click the block to pick
  another look — *Cross-fade*, *Dip to black*, *Flash*, *Push* left / right / up, *Wipe*, *Zoom through*, *Blur* —
  or a length; drag the block sideways to make it longer or shorter. The next clip overlaps the previous one for the
  length of the transition (the video gets that much shorter) and the sound cross-fades too. The Clips tab and the
  clip's right-click menu have the same choices.
- **Music and sound effects**: import MP3, WAV, M4A, OGG or FLAC in the Media tab and drop them on the **Audio**
  row (or *+ At playhead* / *+ From start*). Sounds stay at their time in the final video when you edit the clips,
  overlap freely and are mixed with the clips' own sound. Each shows its waveform and volume line: drag it to move,
  its edges to trim, the yellow dots at its top corners to fade in / out. Right-click for split, duplicate, mute,
  fades, *Background level (25 %)* or *Fit to the video length*; the Clips tab has volume and fade sliders.

Texts, images, subtitles and zooms stay glued to the footage they were added on: trimming, splitting, reordering or
speeding up clips keeps them in sync. **Speed up idle parts automatically** (Clips tab) finds stretches with no
clicks, typing or cursor movement and plays them at 8×.

The **Subs** tab holds the subtitle track: timed cues with one look — *Box* (light text on a translucent dark box),
*Clean* (white text with an outline) or *Social* (big bold text with the spoken word highlighted, TikTok style). They
follow cuts and speed-ups, sit above the TikTok / Reels UI in vertical videos, are burned into the export and can be
downloaded as an `.srt` (timed to the final video). Import an `.srt` / `.vtt`, edit cues by hand, or ask Claude to
transcribe the video.

The **Images** tab puts pictures on the video — a logo, a screenshot, a product photo, a QR code — as an
*Overlay* (drag it on the preview, size, rounded corners, shadow, optionally glued to the page so it follows the
zoom) or *Full screen* (a cutaway / intro or outro card: fill the frame or show the whole picture on a colour, with an
optional slow push-in). Drop an image file on the editor to add it at the playhead. Texts and subtitles render above
images, so a title can sit on a full-screen picture. Pictures are stored once in IndexedDB, not in the undo history.

**Open video…** (or drop a file on the editor) loads any video — an already edited clip, a phone video — instead of
a recording, to add subtitles, texts, cuts or a vertical version. It has no clicks or cursor track, so the camera
stays wide unless you add shots.

Every visual property of a text is data, not code: background / gradient, text colour, border, corner radius,
padding, any Google Fonts family, weight, size, italic, uppercase, letter spacing, alignment, shadow, opacity,
rotation and letter outline.

---

## Edit with Claude (MCP)

The `mcp/` folder contains an [MCP](https://modelcontextprotocol.io) server that lets Claude Code look at the clip
and edit it live in the editor: review frames, disable noisy clicks, tune zooms, and write the texts. Every recorded
click carries the label of the element that was clicked (e.g. *"Save changes"*), so Claude knows what happens in the
video without you describing it.

```
Claude Code ──stdio──► mcp/server.js ◄──WebSocket 127.0.0.1:47821──► editor tab (applies changes live)
```

**Setup (once):**

1. `cd mcp && npm install`
2. Start Claude Code in this project folder. The project's `.mcp.json` registers the `clip-editor` server — approve it
   when asked. (Or register it manually: `claude mcp add clip-editor -- node mcp/server.js`.)
3. Record a clip. The editor shows **Claude: connected** in the toolbar.

Then ask things like *"review the clip and add step-by-step callouts"* or *"remove the accidental clicks and make the
zooms slower"* — or just run **`/mcp__clip-editor__polish`** and let Claude direct the whole edit.

Claude is meant to be the editor, not just a remote control: the server ships a **director guide** (pacing, when to
zoom and when not, text length, consistent look) as MCP instructions, `analyze_video` lets it see the actual pixels
(scene changes, frozen stretches), and `apply_edits` applies a whole plan as one undo step, after which it checks
rendered frames and fixes what looks off.

**Camera engine:** zoom level sized to the clicked element, perceptually smooth (log-scale) zooms, motion styles
(*smooth*, *snappy*, *calm*), automatic pull-back on long pans, motion blur, director **shots** (wide shot or
close-up on any region for any stretch), and an optional inset **frame** on a colour/gradient background.

**Several Claude sessions:** each session starts its own `mcp/server.js`, but only one can own the bridge port. The
first one does; later ones detect it and relay their calls through it, so every session can edit the open clip (and
if the owner exits, another takes over). If the port is held by something else, tools say so explicitly;
`get_status` shows the role (`owner` / `proxy` / `blocked`) and whether the editor is connected.

**Subtitles:** Claude cannot hear audio, so `transcribe` runs Whisper locally in the MCP server (transformers.js, on
the CPU; nothing is uploaded). The first run downloads the model (≈ 250 MB for the default *small*, ≈ 80 MB for
*base*); a minute of speech takes roughly 20–60 s. Claude then proofreads the cues (names, numbers, punctuation) and
picks the look. MCP clients whose model can listen get the soundtrack itself with `get_audio`. Without speech,
Claude can write narration cues itself with `set_subtitles`.

Tools: `get_status`, `get_project`, `get_frame`, `get_contact_sheet`, `seek`, `update_events`, `set_camera`, `add_text`,
`update_text`, `update_texts` (restyle many at once), `remove_text`, `find_idle`, `add_segment`, `update_segment`,
`remove_segment` (cut / speed up stretches), `add_image`, `update_image`, `remove_image` (from a file path, a URL,
SVG graphics Claude draws itself — e.g. one card per item of a spoken list — or a picture already in the project;
`preview` returns the rendered frame and `dx`/`dy` nudge it), `get_transcript` (spoken words with times), `add_shot`, `update_shot`, `remove_shot`, `analyze_video`,
`apply_edits`, `transcribe`, `get_audio`, `set_subtitles`, `update_subtitles`, `set_subtitle_style`, `open_video`,
`set_cursor` (any cursor — Claude can even draw one as SVG — and click
effect), `undo`, `export_video`. Claude can change any
look — colours, fonts, borders, gradients… — live, without touching the editor's code.

The bridge only listens on `127.0.0.1` and only accepts connections from `chrome-extension://` origins; set
`MCR_EXTENSION_ID` to restrict it to this extension's id. `npm test` in `mcp/` runs a smoke test of the bridge.

---

## Project structure

```
├── manifest.json          # Extension manifest (MV3)
├── background.js          # Service worker — orchestrates recording flow
├── .mcp.json              # Registers the clip-editor MCP server for Claude Code
├── content.js             # Injected into recorded tab — tracks clicks, typing, cursor and element labels
├── offscreen.js           # Offscreen document — runs MediaRecorder
├── offscreen.html
├── popup/
│   ├── popup.html         # Extension popup UI
│   ├── popup.js
│   └── popup.css
├── editor/
│   ├── editor.html        # Clip editor page
│   ├── editor.js          # Canvas renderer + automatic camera
│   ├── overlays.js        # Floating text styles + rendering
│   ├── texts.js           # Texts panel, timeline track, drag to place
│   ├── images.js          # Image overlays / full-screen cutaways: assets, rendering, panel
│   ├── segments.js        # Cuts & speed-ups: model, playback, idle detection, timeline bands
│   ├── cursor.js          # Cursor + click effects drawn in post (arrow, glove, dot, custom)
│   ├── shots.js           # Director camera shots (wide / close-up overrides)
│   ├── analysis.js        # Pixel analysis: scene changes, frozen stretches, activity
│   ├── subtitles.js       # Subtitle track: cues, look, rendering, SRT, audio for transcription
│   ├── export.js          # Frame-exact offline export (WebCodecs) + real-time fallback
│   ├── lib/               # Vendored mediabunny (MPL-2.0): demux / encode / MP4 mux
│   ├── bridge.js          # WebSocket client for the Claude MCP server
│   └── editor.css
├── mcp/
│   ├── server.js          # MCP server (stdio) + WebSocket bridge to the editor
│   ├── transcribe.js      # Local Whisper transcription → subtitle cues
│   └── test-bridge.mjs    # Smoke test
└── icons/
```

---

## Requirements

- Google Chrome (or any Chromium-based browser that supports Manifest V3 and `tabCapture`).
- No external dependencies — everything runs locally in the browser.

---

## License

MIT License — Copyright (c) 2026 Edgar Milá

Free to use, modify, distribute, and use commercially. See [LICENSE](LICENSE) for details.
