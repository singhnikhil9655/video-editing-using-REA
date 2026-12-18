'use strict';
/* Clipforge — a browser-based, non-linear video editor.
   Everything runs locally: media never leaves the browser. */
(() => {
  // ---------------------------------------------------------------- utils
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const once = (el, ev) => new Promise(r => el.addEventListener(ev, r, { once: true }));
  const HEAD_W = 132;
  const MIN_DUR = 0.1;
  const FPS = 30;

  const canvas = $('#canvas');
  const ctx = canvas.getContext('2d');
  let W = 1280, H = 720;

  const state = {
    media: [],
    tracks: [
      { id: 'V3', kind: 'video', hidden: false, muted: false },
      { id: 'V2', kind: 'video', hidden: false, muted: false },
      { id: 'V1', kind: 'video', hidden: false, muted: false },
      { id: 'A1', kind: 'audio', hidden: false, muted: false },
      { id: 'A2', kind: 'audio', hidden: false, muted: false },
    ],
    clips: [],
    playhead: 0,
    playing: false,
    zoom: 60, // px per second
    selected: null,
    tool: 'select',
    snap: true,
  };

  const mediaById = id => state.media.find(m => m.id === id);
  const clipById = id => state.clips.find(c => c.id === id);
  const trackById = id => state.tracks.find(t => t.id === id);
  const trackKindFor = kind => (kind === 'audio' ? 'audio' : 'video');
  const isAV = c => c.kind === 'video' || c.kind === 'audio';
  const isVisual = c => c.kind !== 'audio';
  const selectedClip = () => clipById(state.selected);
  const projectDuration = () => state.clips.reduce((m, c) => Math.max(m, c.start + c.dur), 0);

  function defaultProps() {
    return {
      opacity: 100, scale: 100, x: 0, y: 0, rotation: 0,
      brightness: 100, contrast: 100, saturation: 100, hue: 0, sepia: 0, blur: 0,
      volume: 100, fadeIn: 0, fadeOut: 0,
      text: 'Your Title', font: 'system-ui', fontSize: 96, fontWeight: 700, color: '#ffffff',
      textBg: false, textBgColor: '#000000', fill: '#1d3b8f',
    };
  }

  function fmtTC(t) {
    const f = Math.max(0, Math.floor(t * FPS + 1e-6));
    const ff = f % FPS, s = Math.floor(f / FPS);
    const p = n => String(n).padStart(2, '0');
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
  }
  function fmtShort(t) {
    if (!isFinite(t)) return '--:--';
    const s = Math.round(t);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  // ---------------------------------------------------------------- audio graph
  let actx = null, master = null, exportDest = null;
  function audio() {
    if (!actx) {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      master = actx.createGain();
      master.connect(actx.destination);
      exportDest = actx.createMediaStreamDestination();
      master.connect(exportDest);
    }
    return actx;
  }

  // ---------------------------------------------------------------- history
  const undoStack = [], redoStack = [];
  const snapshot = () => JSON.stringify({ clips: state.clips, tracks: state.tracks });
  function pushHistoryFrom(snap) {
    undoStack.push(snap);
    if (undoStack.length > 150) undoStack.shift();
    redoStack.length = 0;
  }
  const pushHistory = () => pushHistoryFrom(snapshot());
  function restore(snap) {
    const s = JSON.parse(snap);
    state.clips = s.clips;
    state.tracks = s.tracks;
    if (!clipById(state.selected)) state.selected = null;
    gcEls();
    renderTimeline();
    renderInspector();
  }
  function undo() {
    if (!undoStack.length) return toast('Nothing to undo');
    redoStack.push(snapshot());
    restore(undoStack.pop());
  }
  function redo() {
    if (!redoStack.length) return toast('Nothing to redo');
    undoStack.push(snapshot());
    restore(redoStack.pop());
  }

  // ---------------------------------------------------------------- media import
  function thumbFrom(source, sw, sh, tw = 192) {
    const th = Math.max(1, Math.round((tw * sh) / sw)) || 108;
    const c = document.createElement('canvas');
    c.width = tw; c.height = th;
    c.getContext('2d').drawImage(source, 0, 0, tw, th);
    return c.toDataURL('image/jpeg', 0.72);
  }

  async function settleDuration(el) {
    if (isFinite(el.duration) && el.duration > 0) return el.duration;
    // MediaRecorder WebM files report Infinity until seeked to the end.
    el.currentTime = 1e7;
    await Promise.race([once(el, 'seeked'), wait(3000)]);
    const d = el.duration;
    el.currentTime = 0;
    await Promise.race([once(el, 'seeked'), wait(1500)]);
    return isFinite(d) && d > 0 ? d : 10;
  }

  async function loadMedia(file) {
    const remote = !(file instanceof Blob);
    const t = file.type || '';
    const kind = t.startsWith('video') ? 'video' : t.startsWith('audio') ? 'audio' : t.startsWith('image') ? 'image' : null;
    if (!kind) { toast(`Unsupported file: ${file.name}`); return null; }
    const url = remote ? file.url : URL.createObjectURL(file);
    const m = { id: uid(), name: file.name, kind, url, file: remote ? null : file, duration: 5, width: 0, height: 0, thumb: null, peaks: null };
    try {
      if (kind === 'image') {
        const img = new Image();
        img.src = url;
        await img.decode();
        m.img = img; m.width = img.naturalWidth; m.height = img.naturalHeight;
        m.thumb = thumbFrom(img, m.width, m.height);
      } else {
        const el = document.createElement(kind);
        el.preload = 'auto'; el.muted = true; el.src = url;
        await new Promise((res, rej) => {
          el.addEventListener('loadedmetadata', res, { once: true });
          el.addEventListener('error', () => rej(new Error('decode')), { once: true });
        });
        m.duration = await settleDuration(el);
        if (kind === 'video') {
          m.width = el.videoWidth; m.height = el.videoHeight;
          el.currentTime = Math.min(1, m.duration / 3);
          await Promise.race([once(el, 'seeked'), wait(2500)]);
          if (el.readyState >= 2 && m.width) m.thumb = thumbFrom(el, m.width, m.height);
        }
        el.removeAttribute('src'); el.load();
      }
    } catch (err) {
      if (!remote) URL.revokeObjectURL(url);
      toast(`Could not read ${file.name}`);
      return null;
    }
    return m;
  }

  async function computeWaveform(m) {
    if (m.kind === 'image' || !m.file || m.file.size > 400e6) return;
    try {
      const buf = await m.file.arrayBuffer();
      const ab = await audio().decodeAudioData(buf);
      const rate = 100;
      const n = Math.ceil(ab.duration * rate);
      const ch = ab.getChannelData(0);
      const step = ab.sampleRate / rate;
      const peaks = new Float32Array(n);
      let max = 0;
      for (let i = 0; i < n; i++) {
        let p = 0;
        const s = Math.floor(i * step), e = Math.min(ch.length, Math.floor((i + 1) * step));
        for (let j = s; j < e; j += 3) { const v = Math.abs(ch[j]); if (v > p) p = v; }
        peaks[i] = p; if (p > max) max = p;
      }
      if (max > 0) for (let i = 0; i < n; i++) peaks[i] /= max;
      m.peaks = peaks; m.peakRate = rate;
      renderTimeline();
    } catch { /* no decodable audio track */ }
  }

  async function importFiles(files) {
    const list = [...files];
    if (!list.length) return;
    toast(`Importing ${list.length} file${list.length > 1 ? 's' : ''}…`);
    let added = 0;
    for (const f of list) {
      const m = await loadMedia(f);
      if (!m) continue;
      state.media.push(m);
      added++;
      renderBin();
      computeWaveform(m);
    }
    if (added) toast(`Imported ${added} item${added > 1 ? 's' : ''} — drag onto the timeline`);
  }

  // ---------------------------------------------------------------- per-clip media elements
  const clipEls = new Map(); // clipId -> { el, gain, mediaId }
  function clipEl(c) {
    let r = clipEls.get(c.id);
    if (r && r.mediaId === c.mediaId) return r;
    const m = mediaById(c.mediaId);
    if (!m) return null;
    const el = document.createElement(m.kind === 'audio' ? 'audio' : 'video');
    el.preload = 'auto'; el.playsInline = true; el.src = m.url;
    const a = audio();
    const src = a.createMediaElementSource(el);
    const gain = a.createGain();
    gain.gain.value = 0;
    src.connect(gain).connect(master);
    r = { el, gain, mediaId: c.mediaId };
    clipEls.set(c.id, r);
    return r;
  }
  function releaseEl(id) {
    const r = clipEls.get(id);
    if (!r) return;
    r.el.pause(); r.gain.disconnect();
    r.el.removeAttribute('src'); r.el.load();
    clipEls.delete(id);
  }
  function gcEls() {
    const ids = new Set(state.clips.map(c => c.id));
    for (const id of [...clipEls.keys()]) if (!ids.has(id)) releaseEl(id);
  }

  function fadeFactor(c, t) {
    const p = c.props, local = t - c.start;
    let f = 1;
    if (p.fadeIn > 0) f = Math.min(f, local / p.fadeIn);
    if (p.fadeOut > 0) f = Math.min(f, (c.dur - local) / p.fadeOut);
    return clamp(f, 0, 1);
  }
  const activeAt = (c, t) => t >= c.start && t < c.start + c.dur;

  // Only clips near the playhead hold a media element, so long timelines built
  // from large files don't open dozens of decoders at once.
  const nearPlayhead = (c, t) => t >= c.start - 3 && t <= c.start + c.dur + 0.5;
  function syncMedia() {
    const t = state.playhead;
    const playing = state.playing && !state.stalled;
    for (const c of state.clips) {
      if (!isAV(c)) continue;
      if (!nearPlayhead(c, t)) { releaseEl(c.id); continue; }
      const r = clipEl(c);
      if (!r) continue;
      const el = r.el;
      const tr = trackById(c.trackId);
      if (activeAt(c, t)) {
        const target = c.in + (t - c.start);
        if (playing) {
          if (el.paused) { if (Math.abs(el.currentTime - target) > 0.15) el.currentTime = target; el.play().catch(() => {}); }
          else if (Math.abs(el.currentTime - target) > 0.3) el.currentTime = target;
        } else {
          if (!el.paused) el.pause();
          if (Math.abs(el.currentTime - target) > 0.02 && !el.seeking) el.currentTime = target;
        }
        const audible = tr && !tr.muted;
        r.gain.gain.value = audible ? (c.props.volume / 100) * fadeFactor(c, t) : 0;
      } else {
        if (!el.paused) el.pause();
        r.gain.gain.value = 0;
        // Pre-roll: cue up clips that start soon.
        if (c.start > t && c.start - t < 1.5 && Math.abs(el.currentTime - c.in) > 0.05 && !el.seeking) el.currentTime = c.in;
      }
    }
  }

  // ---------------------------------------------------------------- compositor
  function filterString(p) {
    const parts = [];
    if (p.brightness !== 100) parts.push(`brightness(${p.brightness}%)`);
    if (p.contrast !== 100) parts.push(`contrast(${p.contrast}%)`);
    if (p.saturation !== 100) parts.push(`saturate(${p.saturation}%)`);
    if (p.hue) parts.push(`hue-rotate(${p.hue}deg)`);
    if (p.sepia) parts.push(`sepia(${p.sepia}%)`);
    if (p.blur) parts.push(`blur(${p.blur}px)`);
    return parts.length ? parts.join(' ') : 'none';
  }
  const hasColorFx = p => filterString(p) !== 'none';

  function fitSize(sw, sh) {
    const f = Math.min(W / sw, H / sh);
    return [sw * f, sh * f];
  }

  function textMetrics(p) {
    ctx.font = `${p.fontWeight} ${p.fontSize}px ${p.font}`;
    const lines = String(p.text).split('\n');
    const lh = p.fontSize * 1.18;
    const w = Math.max(1, ...lines.map(l => ctx.measureText(l).width));
    return { lines, lh, w, h: lh * lines.length, pad: p.fontSize * 0.35 };
  }

  function drawText(p) {
    const m = textMetrics(p);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    if (p.textBg) {
      ctx.fillStyle = p.textBgColor;
      ctx.fillRect(-m.w / 2 - m.pad, -m.h / 2 - m.pad * 0.5, m.w + m.pad * 2, m.h + m.pad);
    } else {
      ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = p.fontSize * 0.15; ctx.shadowOffsetY = p.fontSize * 0.03;
    }
    ctx.fillStyle = p.color;
    m.lines.forEach((l, i) => ctx.fillText(l, 0, -m.h / 2 + m.lh * (i + 0.5)));
  }

  function drawClip(c, t) {
    const p = c.props;
    const alpha = (p.opacity / 100) * fadeFactor(c, t);
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.filter = filterString(p);
    ctx.translate(W / 2 + p.x, H / 2 + p.y);
    ctx.rotate((p.rotation * Math.PI) / 180);
    ctx.scale(p.scale / 100, p.scale / 100);
    if (c.kind === 'video') {
      const r = clipEl(c);
      const el = r && r.el;
      if (el && el.readyState >= 2 && el.videoWidth) {
        const [dw, dh] = fitSize(el.videoWidth, el.videoHeight);
        ctx.drawImage(el, -dw / 2, -dh / 2, dw, dh);
      }
    } else if (c.kind === 'image') {
      const m = mediaById(c.mediaId);
      if (m && m.img) {
        const [dw, dh] = fitSize(m.width, m.height);
        ctx.drawImage(m.img, -dw / 2, -dh / 2, dw, dh);
      }
    } else if (c.kind === 'color') {
      ctx.fillStyle = p.fill;
      ctx.fillRect(-W / 2, -H / 2, W, H);
    } else if (c.kind === 'text') {
      drawText(p);
    }
    ctx.restore();
  }

  function clipBounds(c) {
    const p = c.props, s = p.scale / 100;
    let w = W, h = H;
    if (c.kind === 'video' || c.kind === 'image') {
      const m = mediaById(c.mediaId);
      if (m && m.width) [w, h] = fitSize(m.width, m.height);
    } else if (c.kind === 'text') {
      const m = textMetrics(p);
      w = m.w + (p.textBg ? m.pad * 2 : 0);
      h = m.h + (p.textBg ? m.pad : 0);
    }
    return { cx: W / 2 + p.x, cy: H / 2 + p.y, w: w * s, h: h * s };
  }

  const visualStack = () => state.tracks.filter(t => t.kind === 'video'); // top → bottom

  // True while an on-screen video can't keep up (seeking / buffering).
  function anyActiveStalled() {
    const t = state.playhead;
    for (const c of state.clips) {
      if (c.kind !== 'video' || !activeAt(c, t)) continue;
      const r = clipEls.get(c.id);
      if (!r || r.el.seeking || r.el.readyState < 3) return true;
    }
    return false;
  }

  function anyActiveSeeking() {
    const t = state.playhead;
    for (const c of state.clips) {
      if (c.kind !== 'video' || !activeAt(c, t)) continue;
      const r = clipEls.get(c.id);
      if (r && (r.el.seeking || r.el.readyState < 2)) return true;
    }
    return false;
  }

  function renderFrame() {
    // Hold the previous frame while scrubbing so the monitor doesn't flash black.
    if (!state.playing && anyActiveSeeking()) return;
    const t = state.playhead;
    ctx.save();
    ctx.filter = 'none'; ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
    const stack = visualStack().slice().reverse(); // bottom → top
    for (const tr of stack) {
      if (tr.hidden) continue;
      for (const c of state.clips) if (c.trackId === tr.id && activeAt(c, t)) drawClip(c, t);
    }
    // Selection overlay (never recorded: suppressed while playing/exporting).
    const sc = selectedClip();
    if (sc && !state.playing && !exporting && isVisual(sc) && sc.kind !== 'color' && activeAt(sc, t)) {
      const b = clipBounds(sc);
      ctx.save();
      ctx.translate(b.cx, b.cy);
      ctx.rotate((sc.props.rotation * Math.PI) / 180);
      const lw = Math.max(1.5, W / 700);
      ctx.strokeStyle = '#2f8cff'; ctx.lineWidth = lw;
      ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
      ctx.fillStyle = '#fff';
      const hs = lw * 4;
      for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) ctx.fillRect((x * b.w) / 2 - hs / 2, (y * b.h) / 2 - hs / 2, hs, hs);
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- transport
  let lastTs = null;
  function play() {
    if (state.playing) return;
    const end = projectDuration();
    if (end <= 0) return toast('Add something to the timeline first');
    audio().resume();
    if (state.playhead >= end - 0.01) state.playhead = 0;
    state.playing = true;
    lastTs = null;
    updatePlayBtn();
  }
  function pause() {
    state.playing = false;
    state.stalled = false;
    for (const r of clipEls.values()) r.el.pause();
    updatePlayBtn();
  }
  const togglePlay = () => (state.playing ? pause() : play());
  function setPlayhead(t) {
    state.playhead = Math.max(0, t);
    if (state.playing) for (const r of clipEls.values()) r.el.pause(); // force resync
  }
  function updatePlayBtn() {
    $('#playIcon').innerHTML = state.playing ? '<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>' : '<path d="M7 4v16l13-8z"/>';
  }

  function tick(ts) {
    if (state.playing) {
      // Hold the clock while footage buffers so picture and sound stay in sync.
      const stalled = anyActiveStalled();
      if (stalled !== !!state.stalled) {
        state.stalled = stalled;
        if (exporting) { if (stalled && exporting.rec.state === 'recording') exporting.rec.pause(); else if (!stalled && exporting.rec.state === 'paused') exporting.rec.resume(); }
      }
      if (lastTs !== null && !stalled) state.playhead += Math.min(0.25, (ts - lastTs) / 1000);
      lastTs = ts;
      const end = projectDuration();
      if (state.playhead >= end) {
        state.playhead = end;
        if (exporting) finishExport();
        pause();
      }
      followPlayhead();
      if (exporting) updateExportProgress();
    }
    syncMedia();
    renderFrame();
    updatePlayheadUI();
    requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- media bin
  const AUDIO_ICON = '<svg viewBox="0 0 24 24"><path d="M12 3v10.6A4 4 0 1 0 14 17V7h4V3z"/></svg>';
  function renderBin() {
    const bin = $('#bin');
    if (!state.media.length) {
      bin.innerHTML = `<div class="bin-empty" id="binEmpty">
        <div class="big">⇪</div>
        <p><strong>Import video, audio or images</strong></p>
        <p>Drop files anywhere, or click here</p>
        <button class="demo" id="btnDemo">Try a demo sequence</button>
      </div>`;
      return;
    }
    bin.innerHTML = state.media.map(m => `
      <div class="media-item" draggable="true" data-id="${m.id}" title="${esc(m.name)} — double-click to append to timeline">
        <div class="mthumb k-${m.kind}" style="${m.thumb ? `background-image:url(${m.thumb})` : ''}">
          ${m.kind === 'audio' ? AUDIO_ICON : ''}
          <span class="kind">${m.kind}</span>
          ${m.kind !== 'image' ? `<span class="dur">${fmtShort(m.duration)}</span>` : ''}
        </div>
        <div class="mname">${esc(m.name)}</div>
        <button class="remove" data-remove="${m.id}" title="Remove from project">×</button>
      </div>`).join('');
  }

  $('#bin').addEventListener('click', e => {
    if (e.target.closest('#btnDemo')) { e.stopPropagation(); return loadDemo(); }
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      const id = rm.dataset.remove;
      if (state.clips.some(c => c.mediaId === id)) return toast('This media is used on the timeline — delete those clips first');
      const m = mediaById(id);
      state.media = state.media.filter(x => x.id !== id);
      URL.revokeObjectURL(m.url);
      renderBin();
      return;
    }
    if (e.target.closest('#binEmpty')) $('#fileInput').click();
  });
  $('#bin').addEventListener('dblclick', e => {
    const item = e.target.closest('.media-item');
    if (!item) return;
    const m = mediaById(item.dataset.id);
    const tr = state.tracks.find(t => t.kind === trackKindFor(m.kind) && t.id.endsWith('1'));
    const end = state.clips.filter(c => c.trackId === tr.id).reduce((a, c) => Math.max(a, c.start + c.dur), 0);
    addClipFromMedia(m, tr.id, end);
  });
  $('#bin').addEventListener('dragstart', e => {
    const item = e.target.closest('.media-item');
    if (!item) return;
    e.dataTransfer.setData('application/x-media', item.dataset.id);
    e.dataTransfer.effectAllowed = 'copy';
  });

  // ---------------------------------------------------------------- clip operations
  function addClip(c) {
    state.clips.push(c);
    resolveOverlaps(c);
    state.selected = c.id;
    renderTimeline();
    renderInspector();
    return c;
  }

  function addClipFromMedia(m, trackId, start) {
    const tk = trackKindFor(m.kind);
    let tr = trackById(trackId);
    if (!tr || tr.kind !== tk) tr = state.tracks.find(t => t.kind === tk && t.id.endsWith('1'));
    pushHistory();
    addClip({
      id: uid(), kind: m.kind, mediaId: m.id, trackId: tr.id, name: m.name,
      start: Math.max(0, start), in: 0, dur: m.kind === 'image' ? 5 : m.duration,
      props: defaultProps(),
    });
  }

  function freeVideoTrack(order, t, dur) {
    for (const id of order) {
      const busy = state.clips.some(c => c.trackId === id && c.start < t + dur && c.start + c.dur > t);
      if (!busy) return id;
    }
    return order[0];
  }

  function addGenerated(type) {
    const t = state.playhead, dur = 5;
    const props = defaultProps();
    let kind = 'text', name = 'Title', trackId;
    if (type === 'color') {
      kind = 'color'; name = 'Color Matte';
      trackId = freeVideoTrack(['V1', 'V2', 'V3'], t, dur);
    } else {
      trackId = freeVideoTrack(['V2', 'V3', 'V1'], t, dur);
      props.fadeIn = 0.5; props.fadeOut = 0.5;
      if (type === 'lower') {
        name = 'Lower Third';
        props.text = 'Jordan Rivera\nCreative Director';
        props.fontSize = Math.round(H / 18); props.fontWeight = 600;
        props.textBg = true; props.textBgColor = '#1b1b1f';
        props.x = -Math.round(W * 0.26); props.y = Math.round(H * 0.32);
      } else {
        props.fontSize = Math.round(Math.min(W, H) / 7.5);
      }
    }
    pushHistory();
    addClip({ id: uid(), kind, mediaId: null, trackId, name, start: t, in: 0, dur, props });
  }

  const cloneClip = c => ({ ...JSON.parse(JSON.stringify(c)), id: uid() });

  function resolveOverlaps(c) {
    // Overwrite edit: the moved/added clip wins, neighbours are trimmed or split.
    const s = c.start, e = c.start + c.dur, eps = 1e-6;
    for (const o of [...state.clips]) {
      if (o === c || o.trackId !== c.trackId) continue;
      const os = o.start, oe = o.start + o.dur;
      if (oe <= s + eps || os >= e - eps) continue;
      if (os >= s - eps && oe <= e + eps) {
        state.clips = state.clips.filter(x => x !== o);
      } else if (os < s && oe > e) {
        const right = cloneClip(o);
        right.start = e; right.dur = oe - e;
        if (isAV(o)) right.in = o.in + (e - os);
        right.props.fadeIn = 0; o.props.fadeOut = 0;
        o.dur = s - os;
        state.clips.push(right);
      } else if (os < s) {
        o.dur = s - os;
      } else {
        if (isAV(o)) o.in += e - os;
        o.dur = oe - e; o.start = e;
      }
    }
    gcEls();
  }

  function splitClip(c, t, record = true) {
    if (t <= c.start + 0.02 || t >= c.start + c.dur - 0.02) return false;
    if (record) pushHistory();
    const right = cloneClip(c);
    right.start = t;
    right.dur = c.start + c.dur - t;
    if (isAV(c)) right.in = c.in + (t - c.start);
    right.props.fadeIn = 0;
    c.props.fadeOut = 0;
    c.dur = t - c.start;
    state.clips.push(right);
    return true;
  }

  function splitAtPlayhead() {
    const t = state.playhead;
    const sc = selectedClip();
    const targets = sc && activeAt(sc, t) ? [sc] : state.clips.filter(c => activeAt(c, t));
    if (!targets.length) return toast('No clip under the playhead');
    pushHistory();
    let n = 0;
    for (const c of targets) if (splitClip(c, t, false)) n++;
    if (!n) { undoStack.pop(); return toast('Playhead is at a clip edge'); }
    renderTimeline(); renderInspector();
  }

  function deleteSelected() {
    const c = selectedClip();
    if (!c) return toast('Select a clip to delete');
    pushHistory();
    state.clips = state.clips.filter(x => x !== c);
    state.selected = null;
    gcEls();
    renderTimeline(); renderInspector();
  }

  function duplicateSelected() {
    const c = selectedClip();
    if (!c) return toast('Select a clip to duplicate');
    pushHistory();
    const d = cloneClip(c);
    d.start = c.start + c.dur;
    addClip(d);
  }

  function select(id) {
    if (state.selected === id) return;
    state.selected = id;
    $$('.clip', tlInner).forEach(d => d.classList.toggle('selected', d.dataset.id === id));
    renderInspector();
  }

  // ---------------------------------------------------------------- effects
  const color = vals => c => Object.assign(c.props, { brightness: 100, contrast: 100, saturation: 100, hue: 0, sepia: 0, blur: 0 }, vals);
  const EFFECTS = [
    { group: 'Video Transitions', items: [
      { name: 'Fade In', desc: 'From black over 1s', sw: '#3d63c9', glyph: '◢', apply: c => { c.props.fadeIn = Math.min(1, c.dur / 2); } },
      { name: 'Fade Out', desc: 'To black over 1s', sw: '#3d63c9', glyph: '◣', apply: c => { c.props.fadeOut = Math.min(1, c.dur / 2); } },
      { name: 'Fade In & Out', desc: 'Both ends, 1s', sw: '#3d63c9', glyph: '◆', apply: c => { c.props.fadeIn = c.props.fadeOut = Math.min(1, c.dur / 3); } },
      { name: 'Remove Fades', desc: 'Hard cuts', sw: '#44444b', glyph: '✕', apply: c => { c.props.fadeIn = c.props.fadeOut = 0; } },
    ] },
    { group: 'Color Presets', visual: true, items: [
      { name: 'Black & White', desc: 'Monochrome', sw: 'linear-gradient(135deg,#fff,#000)', apply: color({ saturation: 0, contrast: 112 }) },
      { name: 'Vintage', desc: 'Warm, faded film', sw: 'linear-gradient(135deg,#d9b27c,#6b4a2b)', apply: color({ sepia: 55, contrast: 92, brightness: 106, saturation: 85 }) },
      { name: 'Vivid', desc: 'Punchy color', sw: 'linear-gradient(135deg,#ff3d77,#2fd0ff)', apply: color({ saturation: 155, contrast: 114 }) },
      { name: 'Cinematic', desc: 'Moody contrast', sw: 'linear-gradient(135deg,#0f4c5c,#e36414)', apply: color({ contrast: 122, saturation: 82, brightness: 94 }) },
      { name: 'Faded', desc: 'Soft & airy', sw: 'linear-gradient(135deg,#e9e3d5,#9aa5b1)', apply: color({ contrast: 80, brightness: 112, saturation: 70 }) },
      { name: 'Dreamy Blur', desc: 'Soft focus glow', sw: 'linear-gradient(135deg,#f7c6ff,#8a5cff)', apply: color({ blur: 3, brightness: 110 }) },
      { name: 'Reset Color', desc: 'Remove grading', sw: '#44444b', glyph: '✕', apply: color({}) },
    ] },
    { group: 'Motion', visual: true, items: [
      { name: 'Punch In', desc: 'Scale to 120%', sw: '#7a52c7', glyph: '⤢', apply: c => { c.props.scale = 120; } },
      { name: 'Picture in Picture', desc: 'Top-right corner', sw: '#7a52c7', glyph: '▣', apply: c => Object.assign(c.props, { scale: 32, x: Math.round(W * 0.3), y: -Math.round(H * 0.28), rotation: 0 }) },
      { name: 'Dutch Tilt', desc: 'Rotate 6°', sw: '#7a52c7', glyph: '⟲', apply: c => Object.assign(c.props, { rotation: 6, scale: Math.max(c.props.scale, 115) }) },
      { name: 'Reset Motion', desc: 'Center, 100%', sw: '#44444b', glyph: '✕', apply: c => Object.assign(c.props, { scale: 100, x: 0, y: 0, rotation: 0 }) },
    ] },
    { group: 'Audio', av: true, items: [
      { name: 'Mute Clip', desc: 'Volume 0%', sw: '#23926b', glyph: '🔇', apply: c => { c.props.volume = 0; } },
      { name: 'Boost', desc: 'Volume 175%', sw: '#23926b', glyph: '🔊', apply: c => { c.props.volume = 175; } },
      { name: 'Reset Volume', desc: 'Volume 100%', sw: '#44444b', glyph: '✕', apply: c => { c.props.volume = 100; } },
    ] },
    { group: 'Generators', items: [
      { name: 'Title', desc: 'Centered headline', sw: '#b2459e', glyph: 'T', gen: 'text' },
      { name: 'Lower Third', desc: 'Name & role banner', sw: '#b2459e', glyph: '▁', gen: 'lower' },
      { name: 'Color Matte', desc: 'Solid background', sw: '#b97a22', glyph: '■', gen: 'color' },
    ] },
  ];
  const allEffects = EFFECTS.flatMap(g => g.items.map(it => ({ ...it, group: g })));

  function renderEffects() {
    $('#effects').innerHTML = `<div class="fx-hint">Click to apply to the selected clip, or drag onto any clip.</div>` +
      EFFECTS.map(g => `<div class="fx-group"><h4>${g.group}</h4>${g.items.map(it => `
        <div class="fx-item" draggable="${!it.gen}" data-fx="${esc(it.name)}">
          <span class="sw" style="background:${it.sw}">${it.glyph || ''}</span>
          <div><div>${esc(it.name)}</div><div class="fx-desc">${esc(it.desc)}</div></div>
        </div>`).join('')}</div>`).join('');
  }

  function applyEffect(name, c) {
    const fx = allEffects.find(f => f.name === name);
    if (!fx) return;
    if (fx.gen) return addGenerated(fx.gen);
    c = c || selectedClip();
    if (!c) return toast('Select a clip on the timeline first');
    if (fx.group.visual && !isVisual(c)) return toast(`${fx.name} only applies to visual clips`);
    if (fx.group.av && !isAV(c)) return toast(`${fx.name} only applies to clips with audio`);
    pushHistory();
    fx.apply(c);
    if (state.selected !== c.id) select(c.id);
    renderTimeline();
    renderInspector();
    toast(`Applied ${fx.name}`);
  }

  $('#effects').addEventListener('click', e => {
    const it = e.target.closest('.fx-item');
    if (it) applyEffect(it.dataset.fx);
  });
  $('#effects').addEventListener('dragstart', e => {
    const it = e.target.closest('.fx-item');
    if (!it) return;
    e.dataTransfer.setData('application/x-effect', it.dataset.fx);
    e.dataTransfer.effectAllowed = 'copy';
  });

  // ---------------------------------------------------------------- inspector
  let editing = false;
  const SECTIONS = {
    motion: ['x', 'y', 'scale', 'rotation'],
    opacity: ['opacity', 'fadeIn', 'fadeOut'],
    color: ['brightness', 'contrast', 'saturation', 'hue', 'sepia', 'blur'],
    audio: ['volume'],
  };

  function slider(key, label, min, max, step, val) {
    return `<div class="prop"><label title="${label}">${label}</label>
      <input type="range" data-key="${key}" min="${min}" max="${max}" step="${step}" value="${val}">
      <input type="number" data-key="${key}" min="${min}" max="${max}" step="${step}" value="${+(+val).toFixed(2)}"></div>`;
  }
  function section(id, title, body, open = true, badge = '') {
    return `<details class="insp-sec" data-sec="${id}" ${open ? 'open' : ''}><summary>${title}${badge ? ` <span class="fx-badge">${badge}</span>` : ''}
      ${SECTIONS[id] ? `<button class="reset" data-reset="${id}" title="Reset ${title}">↺ Reset</button>` : ''}</summary>${body}</details>`;
  }

  const openSecs = {};
  function renderInspector() {
    const el = $('#inspector');
    const c = selectedClip();
    if (!c) {
      el.innerHTML = `<div class="empty">Select a clip on the timeline to adjust motion, opacity, color, audio and text.<br><br>
        <span class="muted">Tip: drag an effect from the Effects tab onto a clip.</span></div>`;
      return;
    }
    $$('.insp-sec', el).forEach(d => { openSecs[d.dataset.sec] = d.open; });
    const p = c.props;
    const isOpen = (id, dflt = true) => (id in openSecs ? openSecs[id] : dflt);
    const maxFade = Math.max(0.1, +(c.dur / 2).toFixed(2));
    let html = `<div class="insp-head">
      <div class="name-row"><span class="kbadge k-${c.kind}">${c.kind}</span><input data-key="name" value="${esc(c.name)}"></div>
      <div class="insp-meta"><span>Start ${fmtTC(c.start)}</span><span>Dur ${fmtTC(c.dur)}</span><span>${c.trackId}</span></div>
    </div>`;
    if (c.kind === 'text') {
      html += section('text', 'Text', `
        <div class="prop wide"><label>Content</label><textarea data-key="text" spellcheck="false">${esc(p.text)}</textarea></div>
        <div class="prop wide"><label>Font</label><select data-key="font">
          ${[['system-ui', 'System Sans'], ['Georgia, serif', 'Serif'], ['"Courier New", monospace', 'Mono'], ['Impact, "Arial Black", sans-serif', 'Impact'], ['"Brush Script MT", cursive', 'Script']]
            .map(([v, l]) => `<option value='${v}' ${p.font === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>
        ${slider('fontSize', 'Size', 8, 400, 1, p.fontSize)}
        ${slider('fontWeight', 'Weight', 100, 900, 100, p.fontWeight)}
        <div class="prop wide"><label>Fill</label><input type="color" data-key="color" value="${p.color}"></div>
        <div class="prop wide"><label>Background</label><label class="toggle"><input type="checkbox" data-key="textBg" ${p.textBg ? 'checked' : ''}> Show box</label></div>
        <div class="prop wide"><label>Box color</label><input type="color" data-key="textBgColor" value="${p.textBgColor}"></div>`, isOpen('text'));
    }
    if (c.kind === 'color') {
      html += section('fill', 'Color Matte', `<div class="prop wide"><label>Color</label><input type="color" data-key="fill" value="${p.fill}"></div>`, isOpen('fill'));
    }
    if (isVisual(c)) {
      html += section('motion', 'Motion', `
        ${slider('x', 'Position X', -W, W, 1, p.x)}
        ${slider('y', 'Position Y', -H, H, 1, p.y)}
        ${slider('scale', 'Scale', 0, 400, 1, p.scale)}
        ${slider('rotation', 'Rotation', -180, 180, 1, p.rotation)}`, isOpen('motion'));
      html += section('opacity', 'Opacity', `
        ${slider('opacity', 'Opacity', 0, 100, 1, p.opacity)}
        ${slider('fadeIn', 'Fade in (s)', 0, maxFade, 0.05, Math.min(p.fadeIn, maxFade))}
        ${slider('fadeOut', 'Fade out (s)', 0, maxFade, 0.05, Math.min(p.fadeOut, maxFade))}`, isOpen('opacity'));
      html += section('color', 'Lumetri Color', `
        ${slider('brightness', 'Exposure', 0, 200, 1, p.brightness)}
        ${slider('contrast', 'Contrast', 0, 200, 1, p.contrast)}
        ${slider('saturation', 'Saturation', 0, 300, 1, p.saturation)}
        ${slider('hue', 'Hue shift', -180, 180, 1, p.hue)}
        ${slider('sepia', 'Warmth', 0, 100, 1, p.sepia)}
        ${slider('blur', 'Blur', 0, 30, 0.5, p.blur)}`, isOpen('color', c.kind !== 'text'), hasColorFx(p) ? 'fx' : '');
    }
    if (isAV(c)) {
      html += section('audio', 'Audio', `
        ${slider('volume', 'Volume %', 0, 200, 1, p.volume)}
        ${c.kind === 'audio' ? slider('fadeIn', 'Fade in (s)', 0, maxFade, 0.05, Math.min(p.fadeIn, maxFade)) + slider('fadeOut', 'Fade out (s)', 0, maxFade, 0.05, Math.min(p.fadeOut, maxFade)) : ''}`, isOpen('audio'));
    }
    el.innerHTML = html;
  }

  function refreshInspectorValues() {
    const c = selectedClip();
    if (!c) return;
    $$('#inspector [data-key]').forEach(inp => {
      if (inp === document.activeElement) return;
      const k = inp.dataset.key;
      const v = k === 'name' ? c.name : c.props[k];
      if (inp.type === 'checkbox') inp.checked = !!v;
      else if (inp.type === 'number') inp.value = +(+v).toFixed(2);
      else inp.value = v;
    });
  }

  const inspector = $('#inspector');
  inspector.addEventListener('input', e => {
    const inp = e.target, k = inp.dataset.key, c = selectedClip();
    if (!k || !c) return;
    if (!editing) { pushHistory(); editing = true; }
    let v;
    if (inp.type === 'checkbox') v = inp.checked;
    else if (inp.type === 'range' || inp.type === 'number') { v = parseFloat(inp.value); if (!isFinite(v)) return; }
    else v = inp.value;
    if (k === 'name') c.name = v; else c.props[k] = v;
    $$(`#inspector [data-key="${k}"]`).forEach(o => { if (o !== inp) o.value = inp.type === 'range' ? +(+v).toFixed(2) : v; });
    if (k === 'name' || k === 'fadeIn' || k === 'fadeOut') updateClipDiv(c);
  });
  const endEdit = () => { editing = false; };
  inspector.addEventListener('change', e => { endEdit(); if (['brightness', 'contrast', 'saturation', 'hue', 'sepia', 'blur'].includes(e.target.dataset.key)) updateClipDiv(selectedClip()); });
  inspector.addEventListener('focusout', endEdit);
  inspector.addEventListener('click', e => {
    const r = e.target.closest('[data-reset]');
    if (!r) return;
    e.preventDefault();
    const c = selectedClip();
    if (!c) return;
    pushHistory();
    const d = defaultProps();
    for (const k of SECTIONS[r.dataset.reset]) c.props[k] = d[k];
    renderInspector(); updateClipDiv(c);
  });

  // ---------------------------------------------------------------- timeline
  const tlScroll = $('#tlScroll');
  const tlInner = $('#tlInner');
  const laneWidth = () => Math.max((projectDuration() + 30) * state.zoom, tlScroll.clientWidth - HEAD_W + 200);
  const timeAtX = clientX => Math.max(0, (clientX - tlInner.getBoundingClientRect().left - HEAD_W) / state.zoom);

  function renderTimeline() {
    const cw = laneWidth();
    tlInner.style.width = `${HEAD_W + cw}px`;
    tlScroll.classList.toggle('razor', state.tool === 'razor');
    tlInner.classList.toggle('razor', state.tool === 'razor');
    const eye = h => `<svg viewBox="0 0 24 24">${h ? '<path d="M2 5l17 15 1.4-1.4L3.4 3.6zM12 6c5 0 9 4.5 10 6-.5.8-1.7 2.3-3.4 3.6L8.8 6.4C9.8 6.2 10.9 6 12 6zM4.6 8.6l2.5 2.3a5 5 0 0 0 6.3 5.7l2 1.8c-1 .4-2.2.6-3.4.6-5 0-9-4.5-10-6 .5-.9 1.4-2.4 2.6-3.4z"/>' : '<path d="M12 6c5 0 9 4.5 10 6-1 1.5-5 6-10 6S3 13.5 2 12c1-1.5 5-6 10-6zm0 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/>'}</svg>`;
    let html = `<div class="tl-row ruler-row"><div class="tl-head corner" id="tlTc">${fmtTC(state.playhead)}</div>
      <div class="ruler-wrap" id="rulerWrap" style="width:${cw}px"><canvas id="ruler"></canvas></div></div>`;
    for (const tr of state.tracks) {
      const hasClips = state.clips.some(c => c.trackId === tr.id);
      html += `<div class="tl-row track ${tr.kind} ${tr.hidden ? 'hidden-track' : ''}" data-track="${tr.id}">
        <div class="tl-head ${tr.kind}">
          <span class="tname">${tr.id}</span>
          ${tr.kind === 'video' ? `<button class="tbtn ${tr.hidden ? 'on' : ''}" data-act="hide" data-track="${tr.id}" title="Toggle track output">${eye(tr.hidden)}</button>` : ''}
          <button class="tbtn ${tr.muted ? 'on' : ''}" data-act="mute" data-track="${tr.id}" title="Mute track">M</button>
        </div>
        <div class="lane" data-track="${tr.id}" style="width:${cw}px">${hasClips ? '' : `<span class="lane-hint">${tr.kind === 'video' ? 'Drop video, images or titles here' : 'Drop audio here'}</span>`}</div>
      </div>`;
    }
    html += `<div class="playhead" id="playhead"><div class="ph-head"></div></div>`;
    tlInner.innerHTML = html;
    for (const c of state.clips) {
      const lane = tlInner.querySelector(`.lane[data-track="${c.trackId}"]`);
      if (lane) lane.appendChild(buildClipDiv(c));
    }
    drawRuler();
    updatePlayheadUI();
    $('#tcDuration').textContent = fmtTC(projectDuration());
  }

  function buildClipDiv(c) {
    const d = document.createElement('div');
    d.className = `clip k-${c.kind}${c.id === state.selected ? ' selected' : ''}`;
    d.dataset.id = c.id;
    d.innerHTML = `<div class="thumbs"></div><canvas class="wave"></canvas><div class="clabel"></div>
      <div class="fade fi"></div><div class="fade fo"></div><div class="trim l"></div><div class="trim r"></div>`;
    const m = mediaById(c.mediaId);
    if (m && m.thumb && c.kind !== 'audio') d.style.setProperty('--thumb', `url(${m.thumb})`);
    updateClipDiv(c, d);
    return d;
  }

  function updateClipDiv(c, d) {
    d = d || tlInner.querySelector(`.clip[data-id="${c.id}"]`);
    if (!d) return;
    const z = state.zoom, w = Math.max(2, c.dur * z);
    d.style.left = `${c.start * z}px`;
    d.style.width = `${w}px`;
    const fx = hasColorFx(c.props) || c.props.scale !== 100 || c.props.x || c.props.y || c.props.rotation;
    d.querySelector('.clabel').innerHTML = `${fx && isVisual(c) ? '<span class="fxdot"></span>' : ''}${esc(c.kind === 'text' ? `T  ${c.props.text.split('\n')[0]}` : c.name)}`;
    d.querySelector('.fi').style.width = `${Math.min(w, c.props.fadeIn * z)}px`;
    d.querySelector('.fo').style.width = `${Math.min(w, c.props.fadeOut * z)}px`;
    drawWave(d.querySelector('.wave'), c, w);
  }

  function drawWave(cv, c, widthPx) {
    const m = mediaById(c.mediaId);
    if (!m || !m.peaks) { cv.style.display = 'none'; return; }
    cv.style.display = '';
    const w = Math.max(1, Math.min(Math.floor(widthPx), 4096));
    const h = c.kind === 'audio' ? 30 : 24;
    cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    g.fillStyle = c.kind === 'audio' ? 'rgba(190,255,225,.85)' : 'rgba(255,255,255,.55)';
    const vol = Math.min(2, c.props.volume / 100);
    for (let x = 0; x < w; x++) {
      const t = c.in + (x / w) * c.dur;
      const a = (m.peaks[Math.floor(t * m.peakRate)] || 0) * vol;
      const bh = Math.max(1, Math.min(1, a) * h * 0.92);
      g.fillRect(x, (h - bh) / 2, 1, bh);
    }
  }

  function drawRuler() {
    const cv = $('#ruler');
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const vw = Math.max(1, tlScroll.clientWidth - HEAD_W);
    cv.width = vw * dpr; cv.height = 28 * dpr;
    cv.style.width = `${vw}px`;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = '#26262a'; g.fillRect(0, 0, vw, 28);
    const z = state.zoom, sl = tlScroll.scrollLeft;
    const steps = [1 / FPS * 5, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const major = steps.find(s => s * z >= 90) || 600;
    const minor = major / 5;
    g.strokeStyle = '#55555d'; g.fillStyle = '#9a9aa3';
    g.font = '10px ui-monospace, Menlo, monospace';
    g.beginPath();
    const t0 = Math.floor(sl / z / minor) * minor;
    for (let i = 0; ; i++) {
      const t = t0 + i * minor;
      const x = Math.round(t * z - sl) + 0.5;
      if (x > vw) break;
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      g.moveTo(x, isMajor ? 12 : 21); g.lineTo(x, 28);
      if (isMajor && x >= -40) {
        const label = major < 1 ? fmtTC(t).slice(3) : `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
        g.fillText(label, x + 3, 10);
      }
    }
    g.stroke();
    g.strokeStyle = '#3a3a40';
    g.beginPath(); g.moveTo(0, 27.5); g.lineTo(vw, 27.5); g.stroke();
  }

  function updatePlayheadUI() {
    const ph = $('#playhead');
    if (ph) ph.style.left = `${HEAD_W + state.playhead * state.zoom}px`;
    const tc = fmtTC(state.playhead);
    $('#tcCurrent').textContent = tc;
    const tlTc = $('#tlTc');
    if (tlTc) tlTc.textContent = tc;
  }

  function followPlayhead() {
    const x = state.playhead * state.zoom;
    const vw = tlScroll.clientWidth - HEAD_W;
    if (x < tlScroll.scrollLeft || x > tlScroll.scrollLeft + vw - 40) tlScroll.scrollLeft = Math.max(0, x - 60);
  }

  function setZoom(z, anchorClientX) {
    z = clamp(z, 8, 400);
    const rect = tlScroll.getBoundingClientRect();
    const ax = anchorClientX != null ? anchorClientX - rect.left - HEAD_W : (state.playhead * state.zoom - tlScroll.scrollLeft);
    const tAnchor = (tlScroll.scrollLeft + ax) / state.zoom;
    state.zoom = z;
    $('#zoom').value = z;
    renderTimeline();
    tlScroll.scrollLeft = Math.max(0, tAnchor * z - ax);
    drawRuler();
  }

  // snapping
  function snapTargets(excludeId) {
    const pts = [0, state.playhead];
    for (const c of state.clips) if (c.id !== excludeId) pts.push(c.start, c.start + c.dur);
    return pts;
  }
  let snapLine = null;
  function showSnap(t) {
    if (t == null) { if (snapLine) snapLine.remove(); snapLine = null; return; }
    if (!snapLine) { snapLine = document.createElement('div'); snapLine.className = 'snap-line'; tlInner.appendChild(snapLine); }
    snapLine.style.left = `${HEAD_W + t * state.zoom}px`;
  }
  function snapPoint(t, ex) {
    if (!state.snap) return t;
    let best = t, bd = 8 / state.zoom, hit = null;
    for (const p of snapTargets(ex)) { const d = Math.abs(p - t); if (d < bd) { bd = d; best = p; hit = p; } }
    showSnap(hit);
    return best;
  }
  function snapEdges(s, dur, ex) {
    if (!state.snap) return s;
    let best = s, bd = 8 / state.zoom, hit = null;
    for (const p of snapTargets(ex)) {
      let d = Math.abs(p - s); if (d < bd) { bd = d; best = p; hit = p; }
      d = Math.abs(p - (s + dur)); if (d < bd) { bd = d; best = p - dur; hit = p; }
    }
    showSnap(hit);
    return Math.max(0, best);
  }

  // pointer interactions
  function startScrub(e) {
    e.preventDefault();
    const wasPlaying = state.playing;
    if (wasPlaying) pause();
    setPlayhead(snapPoint(timeAtX(e.clientX), null));
    const move = ev => setPlayhead(state.snap ? snapPoint(timeAtX(ev.clientX), null) : timeAtX(ev.clientX));
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      showSnap(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function startClipDrag(e, c, mode, div) {
    e.preventDefault();
    const snap0 = snapshot();
    const orig = { start: c.start, dur: c.dur, in: c.in, trackId: c.trackId };
    const x0 = e.clientX, y0 = e.clientY;
    const m = mediaById(c.mediaId);
    const limited = isAV(c);
    const srcDur = m ? m.duration : Infinity;
    let moved = false;
    const move = ev => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 3) return;
      if (!moved) { moved = true; div.classList.add('dragging'); }
      const dt = (ev.clientX - x0) / state.zoom;
      if (mode === 'move') {
        c.start = snapEdges(Math.max(0, orig.start + dt), c.dur, c.id);
        const lane = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.lane');
        if (lane) {
          const tr = trackById(lane.dataset.track);
          if (tr && tr.kind === trackKindFor(c.kind) && tr.id !== c.trackId) { c.trackId = tr.id; lane.appendChild(div); }
        }
      } else if (mode === 'trim-l') {
        const minS = limited ? orig.start - orig.in : 0;
        const s = clamp(snapPoint(orig.start + dt, c.id), Math.max(0, minS), orig.start + orig.dur - MIN_DUR);
        const delta = s - orig.start;
        c.start = s; c.dur = orig.dur - delta;
        if (limited) c.in = orig.in + delta;
      } else {
        const maxEnd = limited ? orig.start + (srcDur - orig.in) : Infinity;
        const end = clamp(snapPoint(orig.start + orig.dur + dt, c.id), orig.start + MIN_DUR, maxEnd);
        c.dur = end - orig.start;
      }
      if (c.props.fadeIn + c.props.fadeOut > c.dur) { c.props.fadeIn = Math.min(c.props.fadeIn, c.dur / 2); c.props.fadeOut = Math.min(c.props.fadeOut, c.dur / 2); }
      updateClipDiv(c, div);
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      showSnap(null);
      div.classList.remove('dragging');
      if (!moved) return;
      const changed = c.start !== orig.start || c.dur !== orig.dur || c.trackId !== orig.trackId;
      if (changed) { pushHistoryFrom(snap0); resolveOverlaps(c); }
      renderTimeline(); renderInspector();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  tlInner.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const btn = e.target.closest('.tbtn');
    if (btn) {
      const tr = trackById(btn.dataset.track);
      pushHistory();
      if (btn.dataset.act === 'hide') tr.hidden = !tr.hidden; else tr.muted = !tr.muted;
      renderTimeline();
      return;
    }
    if (e.target.closest('.tl-head')) return;
    if (e.target.closest('.ruler-wrap')) return startScrub(e);
    const div = e.target.closest('.clip');
    if (div) {
      const c = clipById(div.dataset.id);
      if (state.tool === 'razor') {
        const t = snapPoint(timeAtX(e.clientX), null);
        showSnap(null);
        if (splitClip(c, t)) { renderTimeline(); renderInspector(); }
        return;
      }
      select(c.id);
      const mode = e.target.classList.contains('trim') ? (e.target.classList.contains('l') ? 'trim-l' : 'trim-r') : 'move';
      return startClipDrag(e, c, mode, div);
    }
    if (e.target.closest('.lane')) { select(null); startScrub(e); }
  });

  tlInner.addEventListener('dragover', e => {
    const lane = e.target.closest('.lane');
    const types = e.dataTransfer.types;
    if (!lane || !(types.includes('application/x-media') || types.includes('application/x-effect'))) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    $$('.lane.drop', tlInner).forEach(l => l !== lane && l.classList.remove('drop'));
    lane.classList.add('drop');
  });
  tlInner.addEventListener('dragleave', e => {
    const lane = e.target.closest('.lane');
    if (lane && !lane.contains(e.relatedTarget)) lane.classList.remove('drop');
  });
  tlInner.addEventListener('drop', e => {
    const lane = e.target.closest('.lane');
    $$('.lane.drop', tlInner).forEach(l => l.classList.remove('drop'));
    if (!lane) return;
    const mid = e.dataTransfer.getData('application/x-media');
    const fx = e.dataTransfer.getData('application/x-effect');
    if (!mid && !fx) return;
    e.preventDefault(); e.stopPropagation();
    if (mid) {
      const m = mediaById(mid);
      if (m) addClipFromMedia(m, lane.dataset.track, snapPoint(timeAtX(e.clientX), null));
      showSnap(null);
    } else {
      const div = e.target.closest('.clip');
      if (!div) return toast('Drop effects onto a clip');
      applyEffect(fx, clipById(div.dataset.id));
    }
  });

  tlScroll.addEventListener('scroll', drawRuler);
  tlScroll.addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(state.zoom * Math.exp(-e.deltaY * 0.0025), e.clientX);
    } else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX) && tlScroll.scrollHeight <= tlScroll.clientHeight + 1) {
      e.preventDefault();
      tlScroll.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // ---------------------------------------------------------------- monitor interactions
  function fitCanvas() {
    const st = $('#stage');
    const pad = 16;
    const aw = st.clientWidth - pad * 2, ah = st.clientHeight - pad * 2;
    const s = Math.max(0.05, Math.min(aw / W, ah / H));
    canvas.style.width = `${Math.floor(W * s)}px`;
    canvas.style.height = `${Math.floor(H * s)}px`;
  }
  new ResizeObserver(() => { fitCanvas(); drawRuler(); }).observe($('#stage'));

  function canvasPoint(e) {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) * W) / r.width, ((e.clientY - r.top) * H) / r.height];
  }
  function hitTest(x, y) {
    const t = state.playhead;
    for (const tr of visualStack()) {
      if (tr.hidden) continue;
      const hits = state.clips.filter(c => c.trackId === tr.id && activeAt(c, t));
      for (const c of hits) {
        const b = clipBounds(c);
        if (Math.abs(x - b.cx) <= b.w / 2 && Math.abs(y - b.cy) <= b.h / 2) return c;
      }
    }
    return null;
  }
  canvas.addEventListener('pointermove', e => {
    if (e.buttons) return;
    const [x, y] = canvasPoint(e);
    const sc = selectedClip();
    canvas.classList.toggle('can-move', !!(sc && hitTest(x, y) === sc && sc.kind !== 'color'));
  });
  canvas.addEventListener('pointerdown', e => {
    if (state.playing || e.button !== 0) return;
    const [x, y] = canvasPoint(e);
    const c = hitTest(x, y);
    if (!c) { select(null); return; }
    select(c.id);
    if (c.kind === 'color') return;
    e.preventDefault();
    const snap0 = snapshot();
    const ox = c.props.x, oy = c.props.y;
    let moved = false;
    const move = ev => {
      const [nx, ny] = canvasPoint(ev);
      let px = Math.round(ox + nx - x), py = Math.round(oy + ny - y);
      const th = W / 80;
      if (Math.abs(px) < th) px = 0;
      if (Math.abs(py) < th) py = 0;
      if (px !== c.props.x || py !== c.props.y) moved = true;
      c.props.x = px; c.props.y = py;
      refreshInspectorValues();
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (moved) { pushHistoryFrom(snap0); updateClipDiv(c); }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // ---------------------------------------------------------------- export
  let exporting = null;
  let lastExport = null;
  async function saveExportToFolder() {
    if (!lastExport) return null;
    const btn = $('#exportSave');
    btn.disabled = true; btn.textContent = 'Saving…';
    let name = lastExport.name;
    for (let i = 1; i < 50; i++) {
      const res = await fetch(`/save/${encodeURIComponent(name)}`, { method: 'POST', body: lastExport.blob });
      if (res.ok) {
        const { path } = await res.json();
        btn.textContent = 'Saved ✓';
        toast(`Saved to ${path}`);
        return path;
      }
      if (res.status !== 409) break;
      name = lastExport.name.replace(/(\.\w+)$/, ` (${i})$1`);
    }
    btn.disabled = false; btn.textContent = 'Save to folder';
    toast('Saving failed');
    return null;
  }
  const FORMATS = [
    ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'MP4 · H.264 / AAC', 'mp4'],
    ['video/mp4', 'MP4', 'mp4'],
    ['video/webm;codecs=vp9,opus', 'WebM · VP9 / Opus', 'webm'],
    ['video/webm;codecs=vp8,opus', 'WebM · VP8 / Opus', 'webm'],
    ['video/webm', 'WebM', 'webm'],
  ];
  function openExport() {
    if (!state.clips.length) return toast('The timeline is empty — nothing to export');
    if (!window.MediaRecorder || !canvas.captureStream) return toast('This browser cannot record video — try Chrome, Edge or Firefox');
    pause();
    const fmts = FORMATS.filter(f => MediaRecorder.isTypeSupported(f[0]));
    if (!fmts.length) return toast('No supported recording format in this browser');
    $('#exportFormat').innerHTML = fmts.map(f => `<option value="${f[0]}" data-ext="${f[2]}">${f[1]}</option>`).join('');
    $('#exportName').value = ($('#projectName').textContent.trim() || 'my-video').replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase() || 'my-video';
    $('#exportSummary').textContent = `${W}×${H} · ${fmtTC(projectDuration())} · ${state.clips.length} clips`;
    $('#exportProgress').classList.add('hidden');
    $('#exportDownload').classList.add('hidden');
    $('#exportSave').classList.add('hidden');
    $('#exportSave').disabled = false;
    $('#exportSave').textContent = localFolder ? `Save to ${localFolder.folder}` : 'Save to folder';
    $('#exportStart').classList.remove('hidden');
    $('#exportStart').disabled = false;
    $$('#exportModal select, #exportModal input').forEach(x => { x.disabled = false; });
    $('#exportCancel').textContent = 'Cancel';
    $('#exportModal').classList.remove('hidden');
  }

  async function waitSeeks() {
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      syncMedia();
      if (!anyActiveSeeking()) return;
      await wait(50);
    }
  }

  async function startExport() {
    const sel = $('#exportFormat');
    const mime = sel.value, ext = sel.selectedOptions[0].dataset.ext;
    const fps = +$('#exportFps').value;
    const bitrate = +$('#exportBitrate').value;
    $('#exportStart').disabled = true;
    $$('#exportModal select, #exportModal input').forEach(x => { x.disabled = true; });
    await audio().resume();
    state.selected = null; renderInspector();
    $$('.clip.selected', tlInner).forEach(d => d.classList.remove('selected'));
    state.playhead = 0;
    await waitSeeks();
    const stream = canvas.captureStream(fps);
    const at = exportDest.stream.getAudioTracks()[0];
    if (at) stream.addTrack(at);
    let rec;
    try {
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate, audioBitsPerSecond: 192000 });
    } catch (err) {
      toast('Recorder failed to start: ' + err.message);
      $('#exportModal').classList.add('hidden');
      return;
    }
    const chunks = [];
    exporting = { rec, chunks, mime, ext, cancelled: false, name: $('#exportName').value || 'export' };
    rec.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
    rec.onstop = () => {
      const job = exporting;
      exporting = null;
      stream.getVideoTracks().forEach(t => t.stop());
      if (!job || job.cancelled) return;
      const blob = new Blob(job.chunks, { type: job.mime.split(';')[0] });
      const url = URL.createObjectURL(blob);
      const a = $('#exportDownload');
      a.href = url; a.download = `${job.name}.${job.ext}`;
      a.textContent = `Download (${(blob.size / 1048576).toFixed(1)} MB)`;
      a.classList.remove('hidden');
      $('#exportStart').classList.add('hidden');
      $('#exportCancel').textContent = 'Close';
      $('#exportPct').textContent = '100%';
      $('#exportBar').style.width = '100%';
      lastExport = { blob, name: a.download };
      if (localFolder) $('#exportSave').classList.remove('hidden'); else a.click();
      toast('Export complete');
    };
    $('#exportProgress').classList.remove('hidden');
    $('#exportBar').style.width = '0%';
    rec.start(250);
    state.playing = true; lastTs = null; updatePlayBtn();
  }

  function updateExportProgress() {
    const pct = Math.min(100, (state.playhead / Math.max(0.001, projectDuration())) * 100);
    $('#exportBar').style.width = `${pct}%`;
    $('#exportPct').textContent = `${Math.floor(pct)}%`;
  }
  function finishExport() {
    if (exporting && exporting.rec.state === 'recording') exporting.rec.stop();
  }
  function closeExport() {
    if (exporting) { exporting.cancelled = true; pause(); finishExport(); toast('Export cancelled'); }
    $('#exportModal').classList.add('hidden');
  }

  // ---------------------------------------------------------------- demo
  function loadDemo() {
    pushHistory();
    const p = () => defaultProps();
    const mk = (kind, trackId, start, dur, name, props) => ({ id: uid(), kind, mediaId: null, trackId, name, start, in: 0, dur, props: Object.assign(p(), props) });
    const demo = [
      mk('color', 'V1', 0, 4, 'Intro Matte', { fill: '#16213e', fadeIn: 0.6 }),
      mk('color', 'V1', 4, 4, 'Scene Matte', { fill: '#7a2e3b', fadeOut: 0.8 }),
      mk('text', 'V2', 0.4, 3.4, 'Title', { text: 'Clipforge', fontSize: Math.round(H / 6), fadeIn: 0.6, fadeOut: 0.5 }),
      mk('text', 'V3', 1.4, 2.4, 'Subtitle', { text: 'edit · color · export', fontSize: Math.round(H / 20), fontWeight: 400, y: Math.round(H / 7), color: '#9cc8ff', fadeIn: 0.5, fadeOut: 0.5 }),
      mk('text', 'V2', 4.4, 3.2, 'Lower Third', { text: 'Drop your own media\ninto the Project panel', fontSize: Math.round(H / 18), fontWeight: 600, textBg: true, textBgColor: '#111114', x: -Math.round(W * 0.2), y: Math.round(H * 0.3), fadeIn: 0.4, fadeOut: 0.4 }),
    ];
    // Place the demo after anything already on the timeline.
    const offset = projectDuration();
    for (const c of demo) { c.start += offset; state.clips.push(c); }
    state.playhead = offset + 1.6;
    renderTimeline(); renderInspector();
    toast('Demo sequence added — press Space to play');
  }

  // ---------------------------------------------------------------- auto recap
  // Builds a highlight reel: evenly spaced excerpts from every video in the
  // Project panel (in panel order), cross-dissolved on alternating tracks.
  function buildRecap({ minutes = 5, segment = 5, xfade = 0.5, title = 'Highlights', trimEdges = 0.04 } = {}) {
    const videos = state.media.filter(m => m.kind === 'video' && m.duration > segment * 2);
    if (!videos.length) { toast('Import some videos first'); return null; }
    const total = minutes * 60;
    const n = Math.max(videos.length, Math.round((total - xfade) / (segment - xfade)));
    const seg = (total + (n - 1) * xfade) / n;
    // Share excerpts by sqrt(duration) so short videos still get screen time.
    const w = videos.map(m => Math.sqrt(m.duration));
    const wsum = w.reduce((a, b) => a + b, 0);
    const raw = w.map(x => (x / wsum) * n);
    const counts = raw.map(x => Math.max(1, Math.floor(x)));
    let left = n - counts.reduce((a, b) => a + b, 0);
    raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { counts[i]++; left--; } });
    pushHistory();
    pause();
    state.clips = []; state.selected = null; state.playhead = 0;
    gcEls();
    const v0 = videos[0];
    if (v0.width && v0.height) setResolution(v0.width, v0.height);
    let k = 0;
    videos.forEach((m, vi) => {
      const a = m.duration * trimEdges, b = m.duration * (1 - trimEdges) - seg;
      for (let i = 0; i < counts[vi]; i++, k++) {
        const props = defaultProps();
        props.fadeIn = k === 0 ? 1 : xfade;
        props.fadeOut = k === n - 1 ? 1.5 : xfade;
        state.clips.push({
          id: uid(), kind: 'video', mediaId: m.id, trackId: k % 2 ? 'V2' : 'V1', name: m.name,
          start: +(k * (seg - xfade)).toFixed(3), in: +(a + ((i + 0.5) * (b - a)) / counts[vi]).toFixed(3), dur: +seg.toFixed(3), props,
        });
      }
    });
    if (title) {
      const props = defaultProps();
      Object.assign(props, { text: title, fontSize: Math.round(Math.min(W, H) / 7), fadeIn: 0.8, fadeOut: 0.8 });
      state.clips.push({ id: uid(), kind: 'text', mediaId: null, trackId: 'V3', name: 'Title', start: 0.5, in: 0, dur: 4, props });
    }
    setZoom(Math.max(8, (tlScroll.clientWidth - HEAD_W - 40) / total));
    renderTimeline(); renderInspector();
    toast(`Recap built: ${n} excerpts, ${fmtTC(projectDuration())}`);
    return { clips: n, duration: projectDuration(), perVideo: videos.map((m, i) => [m.name, counts[i]]) };
  }

  // ---------------------------------------------------------------- local folder (served by serve.mjs)
  let localFolder = null;
  async function detectFolder() {
    try {
      const res = await fetch('/local/');
      if (!res.ok) return;
      localFolder = await res.json();
      if (!localFolder.files.length) return;
      const b = $('#btnFolder');
      b.textContent = `📁 ${localFolder.folder} (${localFolder.files.length})`;
      b.classList.remove('hidden');
    } catch { /* static hosting without a media folder */ }
  }
  async function importFolder() {
    if (!localFolder) return;
    const have = new Set(state.media.map(m => m.url));
    const files = localFolder.files.filter(f => !have.has(f.url));
    if (!files.length) return toast('Everything in the folder is already imported');
    await importFiles(files);
  }

  // ---------------------------------------------------------------- chrome / global wiring
  $('#fileInput').addEventListener('change', e => { importFiles(e.target.files); e.target.value = ''; });
  const openPicker = () => $('#fileInput').click();
  $('#btnImport').onclick = openPicker;
  $('#btnImport2').onclick = openPicker;
  $('#btnTitle').onclick = () => addGenerated('text');
  $('#btnMatte').onclick = () => addGenerated('color');
  $('#btnFolder').onclick = importFolder;
  $('#exportSave').onclick = saveExportToFolder;
  $('#btnRecap').onclick = () => {
    const v = prompt('Recap length in minutes (built from every video in the Project panel):', '5');
    const min = parseFloat(v);
    if (isFinite(min) && min > 0) buildRecap({ minutes: min });
  };
  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnSplit').onclick = splitAtPlayhead;
  $('#btnDelete').onclick = deleteSelected;
  $('#btnDup').onclick = duplicateSelected;
  $('#btnExport').onclick = openExport;
  $('#exportStart').onclick = startExport;
  $('#exportCancel').onclick = closeExport;
  $('#btnHelp').onclick = () => $('#helpModal').classList.remove('hidden');
  $('#helpClose').onclick = () => $('#helpModal').classList.add('hidden');
  $('#snapToggle').onchange = e => { state.snap = e.target.checked; };
  $('#zoom').oninput = e => setZoom(+e.target.value);
  $('#projectName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
  $('#btnNew').onclick = () => {
    if (state.clips.length && !confirm('Start a new project? The current timeline will be cleared.')) return;
    pause();
    state.clips = []; state.selected = null; state.playhead = 0;
    state.media.forEach(m => URL.revokeObjectURL(m.url));
    state.media = [];
    undoStack.length = 0; redoStack.length = 0;
    gcEls(); renderBin(); renderTimeline(); renderInspector();
  };

  function setTool(t) {
    state.tool = t;
    $$('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
    tlInner.classList.toggle('razor', t === 'razor');
  }
  $$('.tool').forEach(b => { b.onclick = () => setTool(b.dataset.tool); });

  $$('.tab').forEach(b => {
    b.onclick = () => {
      $$('.tab').forEach(x => x.classList.toggle('active', x === b));
      $$('.tab-body').forEach(x => x.classList.toggle('hidden', x.dataset.body !== b.dataset.tab));
    };
  });

  $$('[data-tp]').forEach(b => {
    b.onclick = () => {
      const a = b.dataset.tp;
      if (a === 'play') return togglePlay();
      pause();
      if (a === 'start') setPlayhead(0);
      if (a === 'end') setPlayhead(projectDuration());
      if (a === 'prev') setPlayhead(state.playhead - 1 / FPS);
      if (a === 'next') setPlayhead(state.playhead + 1 / FPS);
      followPlayhead();
    };
  });

  function setResolution(w, h) {
    const sel = $('#resSelect');
    const v = `${w}x${h}`;
    if (![...sel.options].some(o => o.value === v)) sel.add(new Option(`${w}×${h}`, v));
    sel.value = v;
    sel.onchange({ target: sel });
  }
  $('#resSelect').onchange = e => {
    const [w, h] = e.target.value.split('x').map(Number);
    W = w; H = h;
    canvas.width = W; canvas.height = H;
    $('#resBadge').textContent = `${W}×${H}`;
    fitCanvas(); renderInspector();
  };

  // timeline resizer
  $('#resizer').addEventListener('pointerdown', e => {
    e.preventDefault();
    const app = $('#app');
    const startY = e.clientY;
    const startH = $('.timeline-panel').getBoundingClientRect().height;
    const move = ev => {
      const h = clamp(startH - (ev.clientY - startY), 160, window.innerHeight - 260);
      app.style.setProperty('--tl-h', `${h}px`);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // OS file drag & drop
  const overlay = $('#dropOverlay');
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); overlay.classList.remove('hidden'); } });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) overlay.classList.add('hidden'); });
  window.addEventListener('drop', e => {
    overlay.classList.add('hidden');
    if (!hasFiles(e)) return;
    e.preventDefault();
    importFiles(e.dataTransfer.files);
  });

  // keyboard
  window.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
      if (!$('#exportModal').classList.contains('hidden') && !exporting) closeExport();
      $('#helpModal').classList.add('hidden');
      return;
    }
    if (exporting) return;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
    if (mod && k === 'y') { e.preventDefault(); return redo(); }
    if (mod && k === 'k') { e.preventDefault(); return splitAtPlayhead(); }
    if (mod && k === 'd') { e.preventDefault(); return duplicateSelected(); }
    if (mod && k === 'i') { e.preventDefault(); return openPicker(); }
    if (mod) return;
    switch (e.key) {
      case ' ': e.preventDefault(); togglePlay(); break;
      case 'v': case 'V': setTool('select'); break;
      case 'c': case 'C': setTool('razor'); break;
      case 's': case 'S': splitAtPlayhead(); break;
      case 'Delete': case 'Backspace': e.preventDefault(); deleteSelected(); break;
      case 'ArrowLeft': e.preventDefault(); pause(); setPlayhead(state.playhead - (e.shiftKey ? 1 : 1 / FPS)); followPlayhead(); break;
      case 'ArrowRight': e.preventDefault(); pause(); setPlayhead(state.playhead + (e.shiftKey ? 1 : 1 / FPS)); followPlayhead(); break;
      case 'Home': pause(); setPlayhead(0); followPlayhead(); break;
      case 'End': pause(); setPlayhead(projectDuration()); followPlayhead(); break;
      case '=': case '+': setZoom(state.zoom * 1.25); break;
      case '-': case '_': setZoom(state.zoom / 1.25); break;
      case '?': $('#helpModal').classList.remove('hidden'); break;
      default: break;
    }
  });

  window.addEventListener('resize', () => { renderTimeline(); fitCanvas(); });
  window.addEventListener('beforeunload', e => { if (state.clips.length) { e.preventDefault(); e.returnValue = ''; } });

  // ---------------------------------------------------------------- boot
  renderBin();
  renderEffects();
  renderTimeline();
  renderInspector();
  fitCanvas();
  requestAnimationFrame(tick);

  // Debug/automation handle.
  detectFolder();
  window.clipforge = { state, importFiles, importFolder, buildRecap, saveExportToFolder, addGenerated, loadDemo, play, pause, splitAtPlayhead, undo, redo, get lastExport() { return lastExport; } };
})();
