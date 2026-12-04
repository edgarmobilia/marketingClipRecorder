'use strict';

// --- Export ---
// Frame-exact offline render: every output frame is decoded from the
// recording at its exact source time (WebCodecs, via Mediabunny), drawn with
// the same renderFrame() as the preview and encoded at a fixed 60 fps.
// Nothing depends on how fast this machine can render in real time, so the
// file never drops or repeats frames, cuts are exact and speed-ups show every
// frame they should. Real-time canvas recording remains as a fallback.

const EXPORT_FPS = 60;
const AUDIO_FADE_SEC = 0.008; // tiny fade at every cut so splices don't click

let exportJob = null; // { cancelled } while an export runs

class ExportCancelled extends Error {}

exportBtn.addEventListener('click', exportVideo);
document.getElementById('exportCancelBtn').addEventListener('click', () => {
  if (exportJob) exportJob.cancelled = true;
});

// Zoomed frames magnify every compression artefact, so export with a
// generous bitrate scaled to the canvas size (≈40 Mbps at 1440p60)
function exportBitrate(W, H) {
  return Math.round(Math.min(80_000_000, Math.max(12_000_000, W * H * EXPORT_FPS * 0.18)));
}

function setExportUi(on, msg = '') {
  exportBtn.disabled = on;
  previewBtn.disabled = on;
  exportOverlay.style.display = on ? 'flex' : 'none';
  exportFill.style.width = '0%';
  exportPercent.textContent = msg;
}

function setExportProgress(frac, msg) {
  const pct = Math.min(100, Math.round(frac * 100));
  exportFill.style.width = pct + '%';
  exportPercent.textContent = msg || pct + '%';
}

function downloadBlob(blob, fileExt, label = '') {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `clip-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}${label ? '-' + label : ''}.${fileExt}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Several output formats in a row, one file each (texts and layout mode come
// from each format's own layout). The editor returns to its format afterwards;
// nothing in the project changes, so it is not an undo step
async function exportFormats(formats) {
  const original = cameraOptions.aspect || 'source';
  const show = f => { setOutputFormat(f); applyOutputSize(); invalidateCamera(); };
  try {
    for (const f of formats) {
      show(f);
      await exportVideo({ label: f === 'source' ? 'original' : f.replace(':', 'x') });
    }
  } finally {
    show(original);
    rerender();
  }
}

// label: appended to the file name (e.g. the format when exporting several)
async function exportVideo({ label = '' } = {}) {
  if (!videoBlob || exportJob) return;
  const job = exportJob = { cancelled: false };
  const resumeAt = playheadMs / 1000;
  if (isSequencePlaying()) togglePlay();
  stopPlaybackLoop();
  setExportUi(true, 'Preparing...');

  try {
    await Promise.all([fontsReady(), imagesReady()]);
    let result;
    try {
      result = await exportOffline(job);
    } catch (err) {
      if (err instanceof ExportCancelled) throw err;
      console.warn('[MCR export] Offline render failed, recording in real time instead:', err);
      setExportUi(true, 'Recording in real time (do not switch tabs)...');
      result = await exportRealtime(job);
    }
    downloadBlob(result.blob, result.ext, label);
  } catch (err) {
    if (!(err instanceof ExportCancelled)) {
      console.error('[MCR export] Error:', err);
      alert('Export error: ' + err.message);
    }
  } finally {
    exportJob = null;
    setExportUi(false);
    seekTo(resumeAt);
  }
}

// One Mediabunny input per media file used on the timeline
function openInputs(MB) {
  const inputs = new Map();
  for (const id of new Set([...clips.map(c => c.mediaId), ...audioClips.map(a => a.mediaId)])) {
    const blob = mediaBlobs.get(id) || (id === MAIN_MEDIA ? videoBlob : null);
    if (!blob) throw new Error(`The file of "${mediaName(id)}" is missing; re-import it`);
    inputs.set(id, new MB.Input({ source: new MB.BlobSource(blob), formats: MB.ALL_FORMATS }));
  }
  return inputs;
}

const EXPORT_SAMPLE_RATE = 48000;
const EXPORT_CHANNELS = 2;

async function exportOffline(job) {
  if (typeof VideoEncoder === 'undefined') throw new Error('WebCodecs is not available');
  const MB = await import('./lib/mediabunny.min.mjs');
  const inputs = openInputs(MB);
  let output = null;
  try {
    const videoTracks = new Map();
    const audioTracks = new Map();
    for (const [id, input] of inputs) {
      if (!isAudioMedia(mediaById(id))) {
        const vt = await input.getPrimaryVideoTrack();
        if (!vt) throw new Error(`"${mediaName(id)}" has no video track`);
        videoTracks.set(id, vt);
      }
      const at = await input.getPrimaryAudioTrack();
      if (at) audioTracks.set(id, at);
    }
    // Sound only when some clip that plays at 1× has some
    const anyAudio = clips.some(c => c.speed === 1 && c.volume > 0 && audioTracks.has(c.mediaId)) ||
      audioClips.some(a => a.volume > 0 && audioTracks.has(a.mediaId) && a.start < programDurationMs());

    const W = previewCanvas.width, H = previewCanvas.height;
    const videoQuality = new MB.Quality({ bitrate: exportBitrate(W, H) });
    // H.264 plays everywhere; the others only if this machine can't encode it at this size
    const videoCodec = await MB.getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'],
      { width: W, height: H, quality: videoQuality });
    if (!videoCodec) throw new Error(`No video encoder for ${W}x${H}`);
    const audioCodec = anyAudio && await MB.getFirstEncodableAudioCodec(['aac', 'opus'],
      { numberOfChannels: EXPORT_CHANNELS, sampleRate: EXPORT_SAMPLE_RATE });

    output = new MB.Output({
      format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new MB.BufferTarget(),
    });
    const videoSource = new MB.CanvasSource(previewCanvas, {
      codec: videoCodec,
      quality: videoQuality,
      keyFrameInterval: 2,
    });
    output.addVideoTrack(videoSource, { frameRate: EXPORT_FPS });
    let audioSource = null;
    if (audioCodec) {
      audioSource = new MB.AudioBufferSource({ codec: audioCodec, quality: new MB.Quality({ bitrate: 192_000 }) });
      output.addAudioTrack(audioSource);
    }
    await output.start();
    console.log(`[MCR export] Offline ${W}x${H}@${EXPORT_FPS} ${videoCodec}` +
      (audioCodec ? ` + ${audioCodec}` : ' (no audio)') + ` · ${clips.length} clip(s)`);

    // The soundtrack is mixed first (it is small), then fed alongside the
    // frames so the muxer can interleave both tracks
    const mix = audioSource ? await mixAudio(MB, audioTracks, job) : null;
    let failed = false;
    const run = { get cancelled() { return job.cancelled || failed; } };
    const fail = err => { failed = true; throw err; };
    await Promise.all([
      renderVideoFrames(MB, videoTracks, videoSource, run).catch(fail),
      mix && feedAudio(mix, audioSource, run).catch(fail),
    ]);

    setExportProgress(1, 'Finishing file...');
    await output.finalize();
    return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), ext: 'mp4' };
  } catch (err) {
    if (output && output.state !== 'finalized') await output.cancel().catch(() => {});
    throw err;
  } finally {
    for (const input of inputs.values()) input.dispose();
  }
}

// Every output frame: each clip's frames are decoded from its own file at their
// exact source times and drawn with the preview renderer. During a transition
// two clips are visible, so each clip gets its own decoding stream that is
// pulled frame by frame in output order.
async function renderVideoFrames(MB, videoTracks, videoSource, job) {
  const frameCount = Math.max(1, Math.round(programDurationMs() / 1000 * EXPORT_FPS));
  // Which clip(s) each output frame shows, and the source times per clip
  const plan = [];
  const perClip = new Map(); // clip → { times: [], left: n }
  const use = (f) => {
    if (!perClip.has(f.clip)) perClip.set(f.clip, { times: [], left: 0 });
    const e = perClip.get(f.clip);
    e.times.push(f.srcMs / 1000);
    e.left++;
    return f;
  };
  for (let n = 0; n < frameCount; n++) {
    const loc = locate(n * 1000 / EXPORT_FPS);
    plan.push(loc.trans ? { loc, frames: [use(loc.trans.from), use(loc.trans.to)] } : { loc, frames: [use(loc)] });
  }

  const sinks = new Map();
  const streams = new Map(); // clip → { it, shown }
  const nextSample = async (clip) => {
    let st = streams.get(clip);
    if (!st) {
      const id = clip.mediaId;
      if (!sinks.has(id)) sinks.set(id, new MB.VideoSampleSink(videoTracks.get(id)));
      st = { it: sinks.get(id).samplesAtTimestamps(perClip.get(clip).times)[Symbol.asyncIterator](), shown: null };
      streams.set(clip, st);
    }
    const { value, done } = await st.it.next();
    if (!done && value) {
      if (st.shown) st.shown.close();
      st.shown = value;   // a null sample reuses the last real frame
    }
    const e = perClip.get(clip);
    if (--e.left === 0) {
      // Last frame of this clip: keep the sample until it has been drawn
      st.finish = true;
    }
    return st.shown;
  };
  const finishStreams = async () => {
    for (const [clip, st] of streams) {
      if (!st.finish) continue;
      if (st.shown) st.shown.close();
      if (st.it.return) await st.it.return();
      streams.delete(clip);
    }
  };

  try {
    for (let n = 0; n < frameCount; n++) {
      if (job.cancelled) throw new ExportCancelled();
      const { loc, frames } = plan[n];
      const sources = [];
      for (const f of frames) sources.push(await nextSample(f.clip));
      if (sources.every(Boolean)) {
        if (loc.trans) drawTransitionFrame(loc, { sources });
        else drawFrameAt(loc, { source: sources[0] });
      }
      await videoSource.add(n / EXPORT_FPS, 1 / EXPORT_FPS);
      await finishStreams();
      if (n % 10 === 0) setExportProgress(n / frameCount * 0.98);
    }
  } finally {
    for (const st of streams.values()) {
      if (st.shown) st.shown.close();
      if (st.it.return) await st.it.return().catch(() => {});
    }
  }
}

// The whole soundtrack as one stereo 48 kHz buffer. Each 1× clip copies its
// stretch of its file's audio (resampled if needed) at its volume, with a tiny
// fade at every edge so splices don't click. Sped-up / slowed-down clips are
// silent (pitch-shifted audio sounds broken).
async function mixAudio(MB, audioTracks, job) {
  const sr = EXPORT_SAMPLE_RATE;
  const total = Math.max(1, Math.round(programDurationMs() / 1000 * sr));
  const out = Array.from({ length: EXPORT_CHANNELS }, () => new Float32Array(total));
  const fade = Math.round(sr * AUDIO_FADE_SEC);

  const lay = clipLayout();
  for (const { clip: c, start, index } of lay) {
    if (job.cancelled) throw new ExportCancelled();
    // Transitions cross-fade the sound: ramp in over the one into this clip,
    // out over the one into the next
    const rampIn = Math.max(fade, Math.round((lay[index].tr || 0) / 1000 * sr));
    const rampOut = Math.max(fade, Math.round(((lay[index + 1] && lay[index + 1].tr) || 0) / 1000 * sr));
    const track = audioTracks.get(c.mediaId);
    if (!track || c.speed !== 1 || c.volume <= 0) continue;
    const sink = new MB.AudioBufferSink(track);
    const o0 = Math.round(start / 1000 * sr);              // first output sample of the clip
    const o1 = Math.min(total, o0 + Math.round((c.out - c.in) / 1000 * sr));
    for await (const { buffer, timestamp } of sink.buffers(c.in / 1000, c.out / 1000)) {
      if (job.cancelled) throw new ExportCancelled();
      const srcSr = buffer.sampleRate;
      const chans = buffer.numberOfChannels;
      const data = Array.from({ length: chans }, (_, ch) => buffer.getChannelData(ch));
      // Output samples this buffer covers
      const bufStartOut = o0 + (timestamp - c.in / 1000) * sr;
      const a = Math.max(o0, Math.ceil(bufStartOut));
      const b = Math.min(o1, Math.floor(bufStartOut + buffer.length * sr / srcSr));
      for (let o = a; o < b; o++) {
        const pos = (o - bufStartOut) * srcSr / sr;  // fractional index into the buffer
        const i0 = Math.floor(pos), k = pos - i0;
        const i1 = Math.min(buffer.length - 1, i0 + 1);
        let g = c.volume;
        const fromStart = o - o0, toEnd = o1 - 1 - o;
        if (fromStart < rampIn) g *= fromStart / rampIn;
        if (toEnd < rampOut) g *= toEnd / rampOut;
        for (let ch = 0; ch < EXPORT_CHANNELS; ch++) {
          const d = data[Math.min(ch, chans - 1)];
          out[ch][o] += (d[i0] + (d[i1] - d[i0]) * k) * g;
        }
      }
    }
  }
  // Music, voice-over and sound effects on the audio track (program time)
  for (const a of audioClips) {
    if (job.cancelled) throw new ExportCancelled();
    const track = audioTracks.get(a.mediaId);
    if (!track || a.volume <= 0) continue;
    const o0 = Math.round(a.start / 1000 * sr);
    if (o0 >= total) continue;
    const o1 = Math.min(total, o0 + Math.round(audioClipLen(a) / 1000 * sr));
    const sink = new MB.AudioBufferSink(track);
    for await (const { buffer, timestamp } of sink.buffers(a.in / 1000, a.out / 1000)) {
      if (job.cancelled) throw new ExportCancelled();
      const srcSr = buffer.sampleRate;
      const chans = buffer.numberOfChannels;
      const data = Array.from({ length: chans }, (_, ch) => buffer.getChannelData(ch));
      const bufStartOut = o0 + (timestamp - a.in / 1000) * sr;
      const from = Math.max(o0, Math.ceil(bufStartOut));
      const to = Math.min(o1, Math.floor(bufStartOut + buffer.length * sr / srcSr));
      for (let o = from; o < to; o++) {
        const pos = (o - bufStartOut) * srcSr / sr;
        const i0 = Math.floor(pos), k = pos - i0;
        const i1 = Math.min(buffer.length - 1, i0 + 1);
        // Fades plus a tiny edge ramp so a hard start/end doesn't click
        let g = audioClipGain(a, (o - o0) / sr * 1000);
        const fromStart = o - o0, toEnd = o1 - 1 - o;
        if (fromStart < fade) g *= fromStart / fade;
        if (toEnd < fade) g *= toEnd / fade;
        for (let ch = 0; ch < EXPORT_CHANNELS; ch++) {
          const d = data[Math.min(ch, chans - 1)];
          out[ch][o] += (d[i0] + (d[i1] - d[i0]) * k) * g;
        }
      }
    }
  }
  // Volumes above 100 % can push samples past full scale: clip softly
  for (const ch of out) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (v > 1 || v < -1) ch[i] = Math.tanh(v);
    }
  }
  return out;
}

async function feedAudio(mix, audioSource, job) {
  const sr = EXPORT_SAMPLE_RATE;
  const total = mix[0].length;
  for (let pos = 0; pos < total; pos += sr) {
    if (job.cancelled) throw new ExportCancelled();
    const len = Math.min(sr, total - pos);
    const buf = new AudioBuffer({ length: len, numberOfChannels: EXPORT_CHANNELS, sampleRate: sr });
    for (let ch = 0; ch < EXPORT_CHANNELS; ch++) buf.copyToChannel(mix[ch].subarray(pos, pos + len), ch);
    await audioSource.add(buf);
  }
}

// --- Fallback: record the canvas in real time (MediaRecorder) ---
// MP4 (H.264) is accepted by every social/marketing tool; fall back to
// high-bitrate VP9 WebM on Chrome builds that can't record MP4
const EXPORT_MIME_TYPES = [
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp9',
];

async function exportRealtime(job) {
  await seekTo(0);
  // Give enough time to ensure UI is ready and the frame is painted
  await new Promise(r => setTimeout(r, 600));

  ensureAudioCapture();
  for (const c of clips) mediaGain(c.mediaId); // every clip's sound reaches the recorder
  const stream = previewCanvas.captureStream(EXPORT_FPS);
  audioExportDestination.stream.getAudioTracks().forEach(track => stream.addTrack(track));

  const exportMime = EXPORT_MIME_TYPES.find(t => MediaRecorder.isTypeSupported(t)) || 'video/webm';
  const exportExt = exportMime.startsWith('video/mp4') ? 'mp4' : 'webm';
  const mediaRecorder = new MediaRecorder(stream, {
    mimeType: exportMime,
    videoBitsPerSecond: exportBitrate(previewCanvas.width, previewCanvas.height),
    audioBitsPerSecond: 192_000,
  });

  const recordedChunks = [];
  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recordedChunks.push(e.data);
  };
  const stopped = new Promise(resolve => { mediaRecorder.onstop = resolve; });

  // Keep chunks small to handle memory easily
  mediaRecorder.start(100);
  togglePlay();

  const outTotal = programDurationMs() || 1;
  await new Promise(resolve => {
    const progressInterval = setInterval(() => {
      // Stop when the sequence finishes or the user cancels
      if (job.cancelled || !isSequencePlaying()) {
        clearInterval(progressInterval);
        resolve();
      } else {
        setExportProgress(playheadMs / outTotal);
      }
    }, 200);
  });

  if (isSequencePlaying()) togglePlay();
  setExportProgress(1, 'Processing file...');
  if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  await stopped;
  if (job.cancelled) throw new ExportCancelled();
  return { blob: new Blob(recordedChunks, { type: exportMime.split(';')[0] }), ext: exportExt };
}
