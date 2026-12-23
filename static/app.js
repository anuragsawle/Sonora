/* Sonora — YouTube Song Editor & Crossfade Studio */
(() => {
  "use strict";

  const PALETTE = [
    // Warm Beige Daylight Studio: Deep Moss (Lane A) & Warm Terracotta (Lane B)
    { solid: "#46633e", bg: "rgba(70, 99, 62, 0.12)", border: "rgba(70, 99, 62, 0.5)", wave: "#46633e" },
    { solid: "#b36236", bg: "rgba(179, 98, 54, 0.12)", border: "rgba(179, 98, 54, 0.5)", wave: "#b36236" },
    { solid: "#574e42", bg: "rgba(87, 78, 66, 0.10)", border: "rgba(87, 78, 66, 0.42)", wave: "#574e42" },
    { solid: "#3d7a74", bg: "rgba(61, 122, 116, 0.12)", border: "rgba(61, 122, 116, 0.46)", wave: "#3d7a74" },
    { solid: "#8a6d3b", bg: "rgba(138, 109, 59, 0.12)", border: "rgba(138, 109, 59, 0.45)", wave: "#8a6d3b" },
    { solid: "#8b4f47", bg: "rgba(139, 79, 71, 0.12)", border: "rgba(139, 79, 71, 0.45)", wave: "#8b4f47" },
  ];

  const CURVE_LABELS = {
    "equal-power": "Equal power",
    "s-curve": "S-curve",
    "linear": "Linear",
    "exponential": "Exponential",
  };
  const CURVE_SHORT = {
    "equal-power": "Eq power",
    "s-curve": "S-curve",
    "linear": "Linear",
    "exponential": "Exp",
  };

  const STORAGE_KEY = "sonora_project_v1";
  const PROJECTS_STORAGE_KEY = "sonora_projects_v1";
  const API_STORAGE_KEY = "sonora_api_base";
  const DEFAULT_GITHUB_PAGES_API = "https://sonora-ls3l.onrender.com";

  function resolveInitialApiBase() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const fromQuery = (qs.get("api") || "").trim().replace(/\/+$/, "");
      if (fromQuery) {
        localStorage.setItem(API_STORAGE_KEY, fromQuery);
        return fromQuery;
      }
      const saved = (localStorage.getItem(API_STORAGE_KEY) || "").trim().replace(/\/+$/, "");
      if (saved) return saved;
      if (window.location.hostname.endsWith("github.io")) {
        return DEFAULT_GITHUB_PAGES_API;
      }
      return "";
    } catch (_) {
      return "";
    }
  }

  function apiUrl(path) {
    if (!path) return state.apiBase;
    if (/^https?:\/\//i.test(path)) return path;
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    return `${state.apiBase}${cleanPath}`;
  }

  const state = {
    tracks: new Map(),      // trackId -> metadata + peaks[]
    clips: [],              // [{ clipId, id, start, end, volume, fadeIn, fadeOut, colorIdx }]
    transitions: [],        // [{ duration, curve }] length = max(0, clips.length - 1)
    projects: [],           // [{ id, name, updatedAt, clips, transitions, defaultCrossfade, defaultCurve, cushion }]
    activeProjectId: null,
    selectedClipId: null,
    activeXfIndex: null,
    zoomMode: "fit",        // "fit" | pxPerSec number
    defaultCrossfade: 4.0,
    defaultCurve: "equal-power",
    cushion: true,
    loop: false,
    masterVolume: 0.9,
    importerManuallyOpen: false,

    // Playback
    audioCtx: null,
    masterGain: null,
    analyser: null,
    analyserData: null,
    buffers: new Map(),     // trackId -> AudioBuffer
    bufferPromises: new Map(),
    isPlaying: false,
    playStartCtxTime: 0,
    playStartOffset: 0,
    playhead: 0,
    stopAtTime: null,       // optional end boundary for clip audition
    activeNodes: [],
    rafId: null,

    // Polling
    jobs: [],
    seenJobTracks: new Set(),
    pollTimer: null,
    importMode: "rows",     // "rows" | "bulk"
    apiBase: resolveInitialApiBase(),

    // Drag states
    dragSeqIndex: null,
    trimDrag: null,         // { mode: "start"|"end"|"seek", rect }
    rulerDragging: false,
  };

  // DOM helper
  const $ = (id) => document.getElementById(id);

  // ---------- Utility ----------
  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const mins = Math.floor(sec / 60);
    const rem = sec - mins * 60;
    return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
  }

  function parseTime(str) {
    const clean = String(str || "").trim();
    if (!clean) return NaN;
    if (clean.includes(":")) {
      const parts = clean.split(":").map(Number);
      if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    const val = Number(clean);
    return Number.isFinite(val) && val >= 0 ? val : NaN;
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function fmtBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function toast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("toastStack").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, 3600);
  }

  function uid() {
    return `clip_${Math.random().toString(36).slice(2, 10)}`;
  }

  function fadeGains(t, curve) {
    t = clamp(t, 0, 1);
    if (curve === "linear") return [1 - t, t];
    if (curve === "exponential") return [(1 - t) ** 2, t ** 2];
    if (curve === "s-curve") return [0.5 * (1 + Math.cos(Math.PI * t)), 0.5 * (1 - Math.cos(Math.PI * t))];
    const a = t * Math.PI * 0.5;
    return [Math.cos(a), Math.sin(a)];
  }

  function countYoutubeUrls(text) {
    const tokens = String(text || "").split(/[\s,;]+/);
    const found = new Set();
    for (let tok of tokens) {
      tok = tok.trim().replace(/^["'<>]+|["'<>]+$/g, "");
      if (!tok) continue;
      if (!/^https?:\/\//i.test(tok) && /(youtube\.com|youtu\.be|music\.youtube\.com)\//i.test(tok)) {
        tok = "https://" + tok;
      }
      try {
        const u = new URL(tok);
        const h = u.hostname.toLowerCase();
        if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"].includes(h)) {
          found.add(tok);
        }
      } catch (_) {}
    }
    return found.size;
  }

  // ---------- Timeline Math (identical to Python audio_engine.py) ----------
  function computeLayout() {
    const base = [];
    for (let i = 0; i < state.clips.length; i++) {
      const c = state.clips[i];
      const track = state.tracks.get(c.id);
      if (!track) continue;
      const dur = track.duration;
      const coreStart = clamp(c.start, 0, Math.max(0, dur - 0.1));
      const coreEnd = clamp(c.end, coreStart + 0.1, dur);
      base.push({
        ...c,
        track,
        trackDuration: dur,
        coreStart,
        coreEnd,
        coreLength: coreEnd - coreStart,
        padLeft: 0,
        padRight: 0,
        start: coreStart,
        end: coreEnd,
        length: coreEnd - coreStart,
        lane: i % 2,
        inXf: 0,
        outXf: 0,
      });
    }

    // Extend audio outside [coreStart, coreEnd] when cushion protection is enabled
    if (state.cushion) {
      for (let i = 0; i < base.length - 1; i++) {
        const tr = state.transitions[i] || { duration: state.defaultCrossfade, curve: state.defaultCurve };
        const reqDur = Math.max(0, Number(tr.duration) || 0);
        if (reqDur >= 0.02) {
          const availRight = Math.max(0, base[i].trackDuration - base[i].coreEnd);
          const availLeft = Math.max(0, base[i + 1].coreStart);
          base[i].padRight = Math.min(reqDur, availRight);
          base[i + 1].padLeft = Math.min(reqDur, availLeft);
        }
      }
      for (const item of base) {
        item.start = Math.max(0, item.coreStart - item.padLeft);
        item.end = Math.min(item.trackDuration, item.coreEnd + item.padRight);
        item.length = Math.max(0.1, item.end - item.start);
      }
    }

    const clips = [];
    const transitions = [];
    let prevXf = 0;
    let cursor = 0;

    for (let i = 0; i < base.length; i++) {
      const item = base[i];
      item.timelineStart = cursor;
      item.timelineEnd = cursor + item.length;
      clips.push(item);

      if (i < base.length - 1) {
        const tr = state.transitions[i] || { duration: state.defaultCrossfade, curve: state.defaultCurve };
        const nextLen = base[i + 1].length;
        const availLeft = Math.max(0, item.length - prevXf);
        const availRight = Math.max(0, nextLen * 0.95);
        let xfDur = Math.min(Math.max(0, tr.duration), availLeft, availRight);
        if (xfDur < 0.02) xfDur = 0;
        transitions.push({
          index: i,
          requestedDuration: tr.duration,
          duration: xfDur,
          curve: CURVE_LABELS[tr.curve] ? tr.curve : "equal-power",
          overlapStart: cursor + item.length - xfDur,
          overlapEnd: cursor + item.length,
          padLeft: item.padRight,
          padRight: base[i + 1].padLeft,
        });
        item.outXf = xfDur;
        cursor += item.length - xfDur;
        prevXf = xfDur;
      }
    }

    for (let i = 1; i < clips.length; i++) {
      clips[i].inXf = transitions[i - 1] ? transitions[i - 1].duration : 0;
    }

    const totalDuration = clips.length ? clips[clips.length - 1].timelineEnd : 0;
    return { clips, transitions, totalDuration };
  }

  function syncTransitionsArray() {
    const needed = Math.max(0, state.clips.length - 1);
    while (state.transitions.length < needed) {
      state.transitions.push({ duration: state.defaultCrossfade, curve: state.defaultCurve });
    }
    if (state.transitions.length > needed) {
      state.transitions.length = needed;
    }
  }

  // ---------- Persistence & Projects ----------
  function getActiveProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || null;
  }

  function updateProjectsBadge() {
    if ($("projectsCount")) {
      $("projectsCount").textContent = String(Math.max(1, state.projects.length));
    }
    const active = getActiveProject();
    if ($("btnProjects") && active) {
      $("btnProjects").title = `Projects · Active: ${active.name}`;
    }
  }

  function nextUntitledName() {
    const names = new Set(state.projects.map((p) => (p.name || "").toLowerCase()));
    if (!names.has("untitled mix")) return "Untitled mix";
    let n = 2;
    while (names.has(`untitled mix ${n}`)) n += 1;
    return `Untitled mix ${n}`;
  }

  function snapshotProjectPayload() {
    return {
      clips: state.clips.map((c) => ({
        clipId: c.clipId,
        id: c.id,
        start: c.start,
        end: c.end,
        volume: c.volume,
        fadeIn: c.fadeIn,
        fadeOut: c.fadeOut,
        colorIdx: c.colorIdx,
        batchId: c.batchId || null,
        batchOrder: Number.isInteger(c.batchOrder) ? c.batchOrder : null,
      })),
      transitions: state.transitions.map((tr) => ({
        duration: tr.duration,
        curve: tr.curve,
      })),
      defaultCrossfade: state.defaultCrossfade,
      defaultCurve: state.defaultCurve,
      cushion: state.cushion,
    };
  }

  function saveProjectsStore() {
    try {
      localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify({
        activeProjectId: state.activeProjectId,
        projects: state.projects,
      }));
    } catch (_) {}
  }

  function saveProject() {
    try {
      const payload = snapshotProjectPayload();
      let active = getActiveProject();
      if (!active) {
        active = {
          id: `proj_${uid()}`,
          name: nextUntitledName(),
          updatedAt: Date.now(),
          ...payload,
        };
        state.projects.unshift(active);
        state.activeProjectId = active.id;
      } else {
        Object.assign(active, payload, { updatedAt: Date.now() });
      }
      saveProjectsStore();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      updateProjectsBadge();
    } catch (_) {}
  }

  function applyProjectData(data, { warnMissingTracks = false } = {}) {
    stopPlayback();
    if (Number.isFinite(data.defaultCrossfade)) {
      state.defaultCrossfade = clamp(data.defaultCrossfade, 0, 12);
    } else {
      state.defaultCrossfade = 4.0;
    }
    $("globalCrossfadeSlider").value = String(state.defaultCrossfade);
    $("globalCrossfadeVal").textContent = `${state.defaultCrossfade.toFixed(1)}s`;

    state.defaultCurve = (data.defaultCurve && CURVE_LABELS[data.defaultCurve]) ? data.defaultCurve : "equal-power";
    $("globalCrossfadeCurve").value = state.defaultCurve;

    if (typeof data.cushion === "boolean") {
      state.cushion = data.cushion;
    }
    syncCushionCheckboxes();

    let missingCount = 0;
    if (Array.isArray(data.clips)) {
      const validClips = data.clips.filter((c) => {
        const exists = state.tracks.has(c.id);
        if (!exists) missingCount += 1;
        return exists;
      });
      state.clips = validClips.map((c, idx) => {
        const t = state.tracks.get(c.id);
        return {
          clipId: c.clipId || uid(),
          id: c.id,
          start: clamp(Number(c.start) || 0, 0, Math.max(0, t.duration - 0.1)),
          end: clamp(Number(c.end) || t.duration, 0.1, t.duration),
          volume: clamp(Number.isFinite(c.volume) ? Number(c.volume) : 1.0, 0, 1.5),
          fadeIn: clamp(Number(c.fadeIn) || 0, 0, 10),
          fadeOut: clamp(Number(c.fadeOut) || 0, 0, 10),
          colorIdx: Number.isInteger(c.colorIdx) ? c.colorIdx : idx % PALETTE.length,
          batchId: c.batchId || null,
          batchOrder: Number.isInteger(c.batchOrder) ? c.batchOrder : null,
        };
      });
    } else {
      state.clips = [];
    }

    if (Array.isArray(data.transitions)) {
      state.transitions = data.transitions.map((tr) => ({
        duration: clamp(Number(tr.duration) || 0, 0, 15),
        curve: CURVE_LABELS[tr.curve] ? tr.curve : "equal-power",
      }));
    } else {
      state.transitions = [];
    }
    syncTransitionsArray();
    state.selectedClipId = state.clips.length ? state.clips[0].clipId : null;
    state.activeXfIndex = null;
    state.playhead = 0;

    if (warnMissingTracks && missingCount > 0) {
      toast(`${missingCount} track(s) from this project are no longer in the server library`, "error");
    }
  }

  function restoreProject() {
    try {
      const multiRaw = localStorage.getItem(PROJECTS_STORAGE_KEY);
      if (multiRaw) {
        const parsed = JSON.parse(multiRaw);
        if (Array.isArray(parsed.projects) && parsed.projects.length) {
          state.projects = parsed.projects;
          const hasActive = state.projects.some((p) => p.id === parsed.activeProjectId);
          state.activeProjectId = hasActive ? parsed.activeProjectId : state.projects[0].id;
          applyProjectData(getActiveProject(), { warnMissingTracks: false });
          updateProjectsBadge();
          return;
        }
      }

      const raw = localStorage.getItem(STORAGE_KEY);
      const legacy = raw ? JSON.parse(raw) : {};
      const initialProj = {
        id: `proj_${uid()}`,
        name: "Untitled mix",
        updatedAt: Date.now(),
        clips: Array.isArray(legacy.clips) ? legacy.clips : [],
        transitions: Array.isArray(legacy.transitions) ? legacy.transitions : [],
        defaultCrossfade: Number.isFinite(legacy.defaultCrossfade) ? legacy.defaultCrossfade : state.defaultCrossfade,
        defaultCurve: legacy.defaultCurve || state.defaultCurve,
        cushion: typeof legacy.cushion === "boolean" ? legacy.cushion : state.cushion,
      };
      state.projects = [initialProj];
      state.activeProjectId = initialProj.id;
      applyProjectData(initialProj, { warnMissingTracks: false });
      saveProjectsStore();
      updateProjectsBadge();
    } catch (_) {}
  }

  // ---------- API ----------
  async function loadSystemStatus() {
    const ff = $("ffmpegPill");
    const yt = $("ytdlpPill");
    try {
      const res = await fetch(apiUrl("/api/status"));
      const ct = res.headers.get("content-type") || "";
      if (!res.ok || !ct.includes("application/json")) {
        throw new Error("Backend not reachable");
      }
      const data = await res.json();
      ff.className = `status-item ${data.ffmpeg?.available ? "ok" : "warn"}`;
      ff.title = data.ffmpeg?.available ? `FFmpeg ready (${data.ffmpeg.bundled ? "bundled" : "system"})` : "FFmpeg missing";
      yt.className = `status-item ${data.ytdlp?.available ? "ok" : "warn"}`;
      yt.title = data.ytdlp?.available ? `yt-dlp ${data.ytdlp.version}` : "yt-dlp missing";
      if ($("backendBanner")) $("backendBanner").hidden = true;
      return true;
    } catch (_) {
      ff.className = "status-item warn";
      yt.className = "status-item warn";
      if ($("backendBanner")) {
        $("backendBanner").hidden = false;
        if ($("inputApiBase") && state.apiBase) $("inputApiBase").value = state.apiBase;
      }
      return false;
    }
  }

  async function ensureTrackPeaks(track) {
    if (Array.isArray(track.peaks) && track.peaks.length > 0) return track.peaks;
    try {
      const res = await fetch(apiUrl(track.peaksUrl || `/api/peaks/${track.id}`));
      if (res.ok) {
        const peaks = await res.json();
        track.peaks = peaks;
        return peaks;
      }
    } catch (_) {}
    track.peaks = new Array(200).fill(0.3);
    return track.peaks;
  }

  async function loadTracksLibrary() {
    try {
      const res = await fetch(apiUrl("/api/tracks"));
      if (!res.ok) return;
      const data = await res.json();
      const list = data.tracks || [];
      state.tracks.clear();
      for (const t of list) {
        state.tracks.set(t.id, t);
      }
      $("libraryCount").textContent = String(state.tracks.size);
    } catch (_) {}
  }

  function addTrackToTimeline(track, selectNew = false, overrideStart = null, overrideEnd = null, batchMeta = null) {
    if (track && track.id) {
      state.tracks.set(track.id, track);
      $("libraryCount").textContent = String(state.tracks.size);
    }
    const rawStart = overrideStart !== null && overrideStart !== undefined
      ? Number(overrideStart)
      : (track.requestedStart !== null && track.requestedStart !== undefined ? Number(track.requestedStart) : 0);
    const rawEnd = overrideEnd !== null && overrideEnd !== undefined
      ? Number(overrideEnd)
      : (track.requestedEnd !== null && track.requestedEnd !== undefined ? Number(track.requestedEnd) : track.duration);
    const start = clamp(Number.isFinite(rawStart) ? rawStart : 0, 0, Math.max(0, track.duration - 0.1));
    const end = clamp(Number.isFinite(rawEnd) ? rawEnd : track.duration, start + 0.1, track.duration);
    const clip = {
      clipId: uid(),
      id: track.id,
      start,
      end,
      volume: 1.0,
      fadeIn: 0.0,
      fadeOut: 0.0,
      colorIdx: state.clips.length % PALETTE.length,
      batchId: batchMeta?.batchId || null,
      batchOrder: Number.isFinite(batchMeta?.batchOrder) ? batchMeta.batchOrder : null,
    };

    // Preserve exact pasted/entered sequence when multiple links finish out of order
    let insertIdx = state.clips.length;
    if (clip.batchId && clip.batchOrder !== null) {
      const laterIdx = state.clips.findIndex(
        (c) => c.batchId === clip.batchId && c.batchOrder !== null && c.batchOrder > clip.batchOrder
      );
      if (laterIdx !== -1) {
        insertIdx = laterIdx;
      }
    }
    state.clips.splice(insertIdx, 0, clip);
    // Keep alternating Lane A / Lane B colors clean
    state.clips.forEach((c, idx) => {
      c.colorIdx = idx % PALETTE.length;
    });
    syncTransitionsArray();
    if (selectNew || !state.selectedClipId) {
      state.selectedClipId = clip.clipId;
    }
    saveProject();
    // Pre-decode audio in background for instant playback
    ensureAudioBuffer(track.id).catch(() => {});
    renderAll();
  }

  // ---------- Web Audio Live Crossfade Engine ----------
  function ensureAudioCtx() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new Ctx();
      state.masterGain = state.audioCtx.createGain();
      state.masterGain.gain.value = state.masterVolume;
      state.analyser = state.audioCtx.createAnalyser();
      state.analyser.fftSize = 64;
      state.analyser.smoothingTimeConstant = 0.76;
      state.analyserData = new Uint8Array(state.analyser.frequencyBinCount);
      state.masterGain.connect(state.analyser);
      state.analyser.connect(state.audioCtx.destination);
    }
    return state.audioCtx;
  }

  async function ensureAudioBuffer(trackId) {
    if (state.buffers.has(trackId)) return state.buffers.get(trackId);
    if (state.bufferPromises.has(trackId)) return state.bufferPromises.get(trackId);
    const track = state.tracks.get(trackId);
    if (!track) throw new Error("Track not found");

    const promise = (async () => {
      const ctx = ensureAudioCtx();
      const res = await fetch(apiUrl(track.audioUrl || `/api/audio/${trackId}`));
      if (!res.ok) throw new Error(`Failed to fetch audio for ${track.title}`);
      const arr = await res.arrayBuffer();
      const buf = await ctx.decodeAudioData(arr);
      state.buffers.set(trackId, buf);
      state.bufferPromises.delete(trackId);
      return buf;
    })();
    state.bufferPromises.set(trackId, promise);
    promise.catch(() => state.bufferPromises.delete(trackId));
    return promise;
  }

  function stopAudioNodes() {
    for (const node of state.activeNodes) {
      try { node.stop(0); } catch (_) {}
      try { node.disconnect(); } catch (_) {}
    }
    state.activeNodes = [];
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
  }

  function pausePlayback(keepOffset = true) {
    if (state.isPlaying && keepOffset && state.audioCtx) {
      const elapsed = state.audioCtx.currentTime - state.playStartCtxTime;
      state.playhead = Math.max(0, state.playStartOffset + elapsed);
    }
    state.isPlaying = false;
    state.stopAtTime = null;
    stopAudioNodes();
    updateTransportUI();
  }

  function stopPlayback() {
    pausePlayback(false);
    state.playhead = 0;
    updatePlayheadVisual();
    updateTransportUI();
  }

  function buildGainCurveArray(baseVol, t0, t1, isFadeIn, curve, steps = 64) {
    const arr = new Float32Array(steps);
    const denom = Math.max(1, steps - 1);
    for (let i = 0; i < steps; i++) {
      const t = t0 + (t1 - t0) * (i / denom);
      const [gOut, gIn] = fadeGains(t, curve);
      arr[i] = (isFadeIn ? gIn : gOut) * baseVol;
    }
    return arr;
  }

  async function startPlayback(fromTime = null, stopAt = null) {
    const layout = computeLayout();
    if (!layout.clips.length) return;

    const targetStart = fromTime !== null ? clamp(fromTime, 0, layout.totalDuration) : state.playhead;
    if (targetStart >= layout.totalDuration - 0.05 && fromTime === null) {
      state.playhead = 0;
    } else {
      state.playhead = targetStart;
    }

    stopAudioNodes();
    const ctx = ensureAudioCtx();
    if (ctx.state === "suspended") await ctx.resume();

    // Ensure needed buffers are loaded
    const neededIds = [...new Set(
      layout.clips
        .filter((c) => c.timelineEnd > state.playhead && (stopAt === null || c.timelineStart < stopAt))
        .map((c) => c.id)
    )];
    if (!neededIds.length) return;

    $("npSub").textContent = "Buffering audio…";
    try {
      await Promise.all(neededIds.map((id) => ensureAudioBuffer(id)));
    } catch (err) {
      toast(`Playback error: ${err.message}`, "error");
      updateTransportUI();
      return;
    }

    // Re-check layout after async decode
    const nowLayout = computeLayout();
    const startT = state.playhead;
    const baseCtxTime = ctx.currentTime + 0.04;
    state.playStartCtxTime = baseCtxTime;
    state.playStartOffset = startT;
    state.stopAtTime = stopAt;
    state.isPlaying = true;

    for (let i = 0; i < nowLayout.clips.length; i++) {
      const c = nowLayout.clips[i];
      if (c.timelineEnd <= startT) continue;
      if (stopAt !== null && c.timelineStart >= stopAt) continue;

      const buf = state.buffers.get(c.id);
      if (!buf) continue;

      const clipEndLimit = stopAt !== null ? Math.min(c.timelineEnd, stopAt) : c.timelineEnd;
      const playWinStart = Math.max(c.timelineStart, startT);
      const playWinEnd = clipEndLimit;
      if (playWinEnd <= playWinStart + 0.005) continue;

      const when = baseCtxTime + (playWinStart - startT);
      const offsetInClip = playWinStart - c.timelineStart;
      const srcOffset = clamp(c.start + offsetInClip, 0, Math.max(0, buf.duration - 0.01));
      const srcDur = Math.min(playWinEnd - playWinStart, buf.duration - srcOffset);
      if (srcDur <= 0.005) continue;

      const src = ctx.createBufferSource();
      src.buffer = buf;

      const gainNode = ctx.createGain();
      const vol = clamp(c.volume, 0, 1.5);

      // Compute incoming and outgoing fade windows cleanly with NO overlapping AudioParam events
      const inTr = i > 0 ? nowLayout.transitions[i - 1] : null;
      const inDur = c.inXf > 0 ? c.inXf : c.fadeIn;
      const inCurve = c.inXf > 0 ? (inTr?.curve || "equal-power") : "equal-power";
      const fiStart = c.timelineStart;
      const fiEnd = Math.min(c.timelineEnd, c.timelineStart + inDur);
      const hasInFade = inDur > 0.02 && playWinStart < fiEnd && playWinEnd > fiStart;

      const outTr = i < nowLayout.clips.length - 1 ? nowLayout.transitions[i] : null;
      const outDur = c.outXf > 0 ? c.outXf : c.fadeOut;
      const outCurve = c.outXf > 0 ? (outTr?.curve || "equal-power") : "equal-power";
      const foEnd = c.timelineEnd;
      const foStart = Math.max(c.timelineStart, c.timelineEnd - outDur);
      const hasOutFade = outDur > 0.02 && playWinStart < foEnd && playWinEnd > foStart;

      // Only set constant gain when a fade-in does NOT start at exact `when`
      const inStartsNow = hasInFade && Math.max(playWinStart, fiStart) <= playWinStart + 0.001;
      if (!inStartsNow) {
        gainNode.gain.setValueAtTime(vol, when);
      }

      if (hasInFade) {
        const segStart = Math.max(playWinStart, fiStart);
        const segEnd = Math.min(playWinEnd, fiEnd, hasOutFade ? Math.max(segStart + 0.01, foStart) : playWinEnd);
        const dur = segEnd - segStart;
        if (dur > 0.01) {
          const t0 = (segStart - fiStart) / Math.max(0.01, fiEnd - fiStart);
          const t1 = (segEnd - fiStart) / Math.max(0.01, fiEnd - fiStart);
          const curveArr = buildGainCurveArray(vol, t0, t1, true, inCurve, 48);
          const curveAt = baseCtxTime + (segStart - startT);
          gainNode.gain.setValueCurveAtTime(curveArr, curveAt, dur);
          gainNode.gain.setValueAtTime(curveArr[curveArr.length - 1], curveAt + dur + 0.001);
        }
      }

      if (hasOutFade) {
        const minOutStart = hasInFade ? Math.min(playWinEnd - 0.01, fiEnd + 0.002) : playWinStart;
        const segStart = Math.max(playWinStart, foStart, minOutStart);
        const segEnd = Math.min(playWinEnd, foEnd);
        const dur = segEnd - segStart;
        if (dur > 0.01) {
          const t0 = (segStart - foStart) / Math.max(0.01, foEnd - foStart);
          const t1 = (segEnd - foStart) / Math.max(0.01, foEnd - foStart);
          const curveArr = buildGainCurveArray(vol, t0, t1, false, outCurve, 48);
          const curveAt = baseCtxTime + (segStart - startT);
          gainNode.gain.setValueCurveAtTime(curveArr, curveAt, dur);
        }
      }

      src.connect(gainNode);
      gainNode.connect(state.masterGain);
      src.start(when, srcOffset, srcDur);
      state.activeNodes.push(src);
    }

    updateTransportUI();
    tickPlayback();
  }

  function tickPlayback() {
    if (!state.isPlaying || !state.audioCtx) return;
    const layout = computeLayout();
    const cur = state.playStartOffset + Math.max(0, state.audioCtx.currentTime - state.playStartCtxTime);
    const limit = state.stopAtTime !== null ? state.stopAtTime : layout.totalDuration;

    if (cur >= limit) {
      if (state.loop && state.stopAtTime === null && layout.totalDuration > 0.1) {
        startPlayback(0, null);
        return;
      }
      state.playhead = state.stopAtTime !== null ? state.stopAtTime : 0;
      pausePlayback(false);
      updatePlayheadVisual();
      updateTransportUI();
      return;
    }

    state.playhead = cur;
    updateBeatBars();
    updatePlayheadVisual();
    updateTransportUI();
    state.rafId = requestAnimationFrame(tickPlayback);
  }

  function updateBeatBars() {
    const wrap = $("beatBars");
    if (!wrap) return;
    const bars = wrap.children;
    if (!state.isPlaying || !state.analyser || !state.analyserData) {
      wrap.classList.remove("active");
      for (let i = 0; i < bars.length; i++) bars[i].style.transform = "scaleY(0.2)";
      return;
    }
    wrap.classList.add("active");
    state.analyser.getByteFrequencyData(state.analyserData);
    const step = Math.max(1, Math.floor(state.analyserData.length / bars.length));
    for (let i = 0; i < bars.length; i++) {
      const val = state.analyserData[Math.min(state.analyserData.length - 1, i * step + 1)] || 0;
      const scale = (0.18 + (val / 255) * 0.82).toFixed(2);
      bars[i].style.transform = `scaleY(${scale})`;
    }
  }

  function seekTo(sec) {
    const layout = computeLayout();
    const clamped = clamp(sec, 0, layout.totalDuration);
    state.playhead = clamped;
    if (state.isPlaying) {
      startPlayback(clamped, null);
    } else {
      updatePlayheadVisual();
      updateTransportUI();
    }
  }

  // ---------- Rendering ----------
  function renderAll() {
    const hasClips = state.clips.length > 0;
    $("btnExport").disabled = !hasClips;
    $("btnPlayPause").disabled = !hasClips;
    $("timelineEmpty").hidden = hasClips;
    $("timelineViewport").hidden = !hasClips;
    $("sequenceStrip").hidden = !hasClips;

    // Auto-collapse importer only after clips exist unless manually opened
    $("btnHideImporter").hidden = !hasClips;
    if (hasClips && !state.importerManuallyOpen && state.jobs.every((j) => j.status === "ready" || j.status === "error")) {
      // keep open if user just pasted something
    }

    renderTimeline();
    renderSequenceStrip();
    renderInspector();
    updatePlayheadVisual();
    updateTransportUI();
  }

  function getPxPerSec(totalDuration) {
    if (state.zoomMode !== "fit") return Number(state.zoomMode) || 24;
    const viewport = $("timelineViewport");
    const availW = Math.max(360, (viewport.clientWidth || 1000) - 16);
    if (totalDuration <= 0.1) return 24;
    return clamp(availW / totalDuration, 0.4, 90);
  }

  function drawClipWaveform(canvas, peaks, trackDur, startSec, endSec, color) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(10, Math.round(rect.width));
    const h = Math.max(20, Math.round(rect.height));
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    if (!peaks || !peaks.length || trackDur <= 0) return;
    const i0 = clamp(Math.floor((startSec / trackDur) * peaks.length), 0, peaks.length - 1);
    const i1 = clamp(Math.ceil((endSec / trackDur) * peaks.length), i0 + 1, peaks.length);
    const sliceLen = i1 - i0;
    const mid = h / 2;
    const maxAmp = h * 0.42;

    ctx.fillStyle = color;
    ctx.globalAlpha = 0.72;
    const barW = 2;
    const gap = 1;
    const step = barW + gap;
    for (let x = 0; x < w; x += step) {
      const pStart = i0 + Math.floor((x / w) * sliceLen);
      const pEnd = Math.min(i1, i0 + Math.ceil(((x + step) / w) * sliceLen));
      let peak = 0;
      for (let k = pStart; k < Math.max(pStart + 1, pEnd); k++) {
        if (peaks[k] > peak) peak = peaks[k];
      }
      const amp = Math.max(1.5, peak * maxAmp);
      ctx.fillRect(x, mid - amp, barW, amp * 2);
    }
    ctx.globalAlpha = 1;
  }

  function buildFadeMaskSvg(isLeft, color = "rgba(232,224,210,0.68)") {
    if (isLeft) {
      return `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="0,0 100,0 0,100" fill="${color}"/></svg>`;
    }
    return `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="0,0 100,0 100,100" fill="${color}"/></svg>`;
  }

  function renderTimeline() {
    const layout = computeLayout();
    const { clips, transitions, totalDuration } = layout;

    const xfCount = transitions.filter((t) => t.duration > 0).length;
    $("mixStats").textContent = `${clips.length} ${clips.length === 1 ? "song" : "songs"} · ${fmtTime(totalDuration)} · ${xfCount} ${xfCount === 1 ? "crossfade" : "crossfades"}${state.cushion && xfCount > 0 ? " · cushioned" : ""}`;
    $("clockTotal").textContent = fmtTime(totalDuration);

    if (!clips.length) return;

    const pxPerSec = getPxPerSec(totalDuration);
    const vpWidth = $("timelineViewport").clientWidth || 800;
    const totalW = state.zoomMode === "fit"
      ? vpWidth
      : Math.max(vpWidth, Math.ceil(totalDuration * pxPerSec) + 28);
    const area = $("timelineTrackArea");
    area.style.width = `${totalW}px`;

    // Render Time Ruler
    const ruler = $("timeRuler");
    ruler.innerHTML = "";
    const majorStep = pxPerSec < 1.5 ? 120 : pxPerSec < 4 ? 60 : pxPerSec < 12 ? 30 : pxPerSec < 28 ? 10 : pxPerSec < 55 ? 5 : 2;
    const minorStep = majorStep / 2;
    for (let t = 0; t <= totalDuration + 0.01; t += minorStep) {
      const x = t * pxPerSec;
      const isMajor = Math.abs(t / majorStep - Math.round(t / majorStep)) < 0.01;
      const tick = document.createElement("div");
      tick.className = `ruler-tick ${isMajor ? "major" : "minor"}`;
      tick.style.left = `${x}px`;
      ruler.appendChild(tick);
      if (isMajor) {
        const lbl = document.createElement("div");
        lbl.className = "ruler-label";
        lbl.style.left = `${x}px`;
        lbl.textContent = fmtTime(t).replace(/\.0$/, "");
        ruler.appendChild(lbl);
      }
    }

    // Render A/B Lanes
    const laneA = $("laneA");
    const laneB = $("laneB");
    laneA.innerHTML = '<span class="lane-label">A</span>';
    laneB.innerHTML = '<span class="lane-label">B</span>';
    const xfLayer = $("crossfadeLayer");
    xfLayer.innerHTML = "";

    const canvasJobs = [];

    clips.forEach((c, idx) => {
      const pal = PALETTE[c.colorIdx % PALETTE.length];
      const block = document.createElement("div");
      block.className = `clip-block ${c.clipId === state.selectedClipId ? "selected" : ""}`;
      const leftPx = c.timelineStart * pxPerSec;
      const widthPx = Math.max(20, c.length * pxPerSec);
      block.style.left = `${leftPx}px`;
      block.style.width = `${widthPx}px`;
      block.style.setProperty("--clip-bg", pal.bg);
      block.style.setProperty("--clip-border", pal.border);

      const waveCanvas = document.createElement("canvas");
      waveCanvas.className = "clip-wave-canvas";
      block.appendChild(waveCanvas);

      // Left fade mask
      const inMaskDur = c.inXf > 0 ? c.inXf : c.fadeIn;
      if (inMaskDur > 0.05) {
        const m = document.createElement("div");
        m.className = "clip-fade-mask";
        m.style.left = "0";
        m.style.width = `${Math.min(widthPx, inMaskDur * pxPerSec)}px`;
        m.innerHTML = buildFadeMaskSvg(true);
        block.appendChild(m);
      }
      // Right fade mask
      const outMaskDur = c.outXf > 0 ? c.outXf : c.fadeOut;
      if (outMaskDur > 0.05) {
        const m = document.createElement("div");
        m.className = "clip-fade-mask";
        m.style.right = "0";
        m.style.width = `${Math.min(widthPx, outMaskDur * pxPerSec)}px`;
        m.innerHTML = buildFadeMaskSvg(false);
        block.appendChild(m);
      }

      const header = document.createElement("div");
      header.className = "clip-header";
      header.innerHTML = `<span class="clip-idx">#${idx + 1}</span><span class="clip-title">${escapeHtml(c.track.title)}</span>`;
      block.appendChild(header);

      const footer = document.createElement("div");
      footer.className = "clip-footer";
      const padTag = (c.padLeft > 0.05 || c.padRight > 0.05) ? ` (+${(c.padLeft + c.padRight).toFixed(1)}s)` : "";
      footer.innerHTML = `<span>${fmtTime(c.coreStart)} → ${fmtTime(c.coreEnd)}${padTag}</span><span>${fmtTime(c.coreLength)}</span>`;
      block.appendChild(footer);

      block.addEventListener("click", (e) => {
        e.stopPropagation();
        state.selectedClipId = c.clipId;
        closeXfPopover();
        renderAll();
      });
      block.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        seekTo(c.timelineStart);
      });

      (c.lane === 0 ? laneA : laneB).appendChild(block);
      canvasJobs.push({ canvas: waveCanvas, track: c.track, start: c.start, end: c.end, color: pal.wave });
    });

    // Render Crossfade Overlay Bridges & Clickable Pills
    transitions.forEach((tr) => {
      const midX = ((tr.overlapStart + tr.overlapEnd) * 0.5) * pxPerSec;
      if (tr.duration > 0) {
        const zone = document.createElement("div");
        zone.className = "xf-zone";
        zone.style.left = `${tr.overlapStart * pxPerSec}px`;
        zone.style.width = `${Math.max(2, tr.duration * pxPerSec)}px`;
        xfLayer.appendChild(zone);
      }

      const badge = document.createElement("button");
      badge.className = `xf-badge ${tr.duration <= 0 ? "cut" : ""}`;
      badge.style.left = `${midX}px`;
      badge.textContent = tr.duration > 0 ? `${tr.duration.toFixed(1)}s` : "Cut";
      badge.title = "Click to customize crossfade transition";
      badge.addEventListener("click", (e) => {
        e.stopPropagation();
        openXfPopover(tr.index, badge);
      });
      xfLayer.appendChild(badge);
    });

    // Draw clip waveforms after layout pass
    requestAnimationFrame(() => {
      for (const job of canvasJobs) {
        if (job.track.peaks && job.track.peaks.length) {
          drawClipWaveform(job.canvas, job.track.peaks, job.track.duration, job.start, job.end, job.color);
        } else {
          ensureTrackPeaks(job.track).then((peaks) => {
            drawClipWaveform(job.canvas, peaks, job.track.duration, job.start, job.end, job.color);
          });
        }
      }
    });
  }

  function renderSequenceStrip() {
    const layout = computeLayout();
    const { clips, transitions } = layout;
    const row = $("sequenceRow");
    row.innerHTML = "";

    clips.forEach((c, idx) => {
      const pal = PALETTE[c.colorIdx % PALETTE.length];
      const card = document.createElement("div");
      card.className = `seq-card ${c.clipId === state.selectedClipId ? "selected" : ""}`;
      card.style.setProperty("--clip-solid", pal.solid);
      card.style.setProperty("--clip-border", pal.border);
      card.style.animationDelay = `${Math.min(idx, 5) * 40}ms`;
      card.draggable = true;

      card.innerHTML = `
        <div class="seq-card-top">
          <span class="seq-num">${idx + 1}</span>
          <span class="seq-title" title="${escapeHtml(c.track.title)}">${escapeHtml(c.track.title)}</span>
        </div>
        <div class="seq-card-bottom">
          <span class="seq-time">${fmtTime(c.length)}</span>
          <div class="seq-actions">
            <button class="mini-btn" data-act="left" title="Move earlier" ${idx === 0 ? "disabled" : ""}>←</button>
            <button class="mini-btn" data-act="right" title="Move later" ${idx === clips.length - 1 ? "disabled" : ""}>→</button>
            <button class="mini-btn del" data-act="del" title="Remove clip">×</button>
          </div>
        </div>
      `;

      card.addEventListener("click", (e) => {
        const actBtn = e.target.closest("[data-act]");
        if (actBtn) {
          e.stopPropagation();
          const act = actBtn.dataset.act;
          if (act === "left" && idx > 0) moveClip(idx, idx - 1);
          if (act === "right" && idx < state.clips.length - 1) moveClip(idx, idx + 1);
          if (act === "del") removeClip(idx);
          return;
        }
        state.selectedClipId = c.clipId;
        renderAll();
      });

      // Drag and drop reorder
      card.addEventListener("dragstart", (e) => {
        state.dragSeqIndex = idx;
        card.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(idx));
      });
      card.addEventListener("dragend", () => {
        state.dragSeqIndex = null;
        document.querySelectorAll(".seq-card").forEach((el) => el.classList.remove("dragging", "drag-over"));
      });
      card.addEventListener("dragover", (e) => {
        if (state.dragSeqIndex === null || state.dragSeqIndex === idx) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        card.classList.add("drag-over");
      });
      card.addEventListener("dragleave", () => card.classList.remove("drag-over"));
      card.addEventListener("drop", (e) => {
        e.preventDefault();
        card.classList.remove("drag-over");
        if (state.dragSeqIndex !== null && state.dragSeqIndex !== idx) {
          moveClip(state.dragSeqIndex, idx);
        }
      });

      row.appendChild(card);

      if (idx < transitions.length) {
        const tr = transitions[idx];
        const xfBtn = document.createElement("button");
        xfBtn.className = `seq-xf-btn ${tr.duration <= 0 ? "cut" : ""}`;
        xfBtn.innerHTML = `
          <span>${tr.duration > 0 ? `${tr.duration.toFixed(1)}s` : "Cut"}</span>
          <span class="seq-xf-label">${tr.duration > 0 ? CURVE_SHORT[tr.curve] : "0.0s"}</span>
        `;
        xfBtn.title = "Customize crossfade between these songs";
        xfBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openXfPopover(idx, xfBtn);
        });
        row.appendChild(xfBtn);
      }
    });
  }

  function getSelectedClipLayout() {
    const layout = computeLayout();
    const idx = layout.clips.findIndex((c) => c.clipId === state.selectedClipId);
    if (idx === -1) return null;
    return { clip: layout.clips[idx], index: idx, layout };
  }

  function renderInspector() {
    const info = getSelectedClipLayout();
    if (!info) {
      $("inspectorEmpty").hidden = false;
      $("inspectorBody").hidden = true;
      return;
    }
    const { clip, index, layout } = info;
    const pal = PALETTE[clip.colorIdx % PALETTE.length];

    $("inspectorEmpty").hidden = true;
    $("inspectorBody").hidden = false;
    $("inspColorDot").style.background = pal.solid;
    $("inspTitle").textContent = `#${index + 1} ${clip.track.title}`;
    const padInfo = [];
    if (clip.padLeft > 0.05) padInfo.push(`-${clip.padLeft.toFixed(1)}s`);
    if (clip.padRight > 0.05) padInfo.push(`+${clip.padRight.toFixed(1)}s`);
    const padStr = padInfo.length ? ` · Cushion ${padInfo.join(" / ")}` : "";
    $("inspSubtitle").textContent = `Original ${fmtTime(clip.track.duration)} · Selected ${fmtTime(clip.coreLength)}${padStr}${clip.track.author ? ` · ${clip.track.author}` : ""}`;

    $("inputStartTime").value = fmtTime(clip.coreStart);
    $("inputEndTime").value = fmtTime(clip.coreEnd);
    const volPct = Math.round(clip.volume * 100);
    $("sliderClipVolume").value = String(volPct);
    $("valClipVolume").textContent = `${volPct}%`;
    $("sliderFadeIn").value = String(clip.fadeIn);
    $("valFadeIn").textContent = `${clip.fadeIn.toFixed(1)}s`;
    $("sliderFadeOut").value = String(clip.fadeOut);
    $("valFadeOut").textContent = `${clip.fadeOut.toFixed(1)}s`;

    $("btnPreviewOutXf").disabled = index >= layout.clips.length - 1;

    drawTrimCanvas();
  }

  function drawTrimCanvas() {
    const info = getSelectedClipLayout();
    if (!info) return;
    const { clip } = info;
    const canvas = $("trimCanvas");
    const rect = $("waveformWrap").getBoundingClientRect();
    if (rect.width < 10) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    const pal = PALETTE[clip.colorIdx % PALETTE.length];
    const dur = clip.track.duration || 1;
    const xStart = (clip.coreStart / dur) * w;
    const xEnd = (clip.coreEnd / dur) * w;
    const xPadStart = (clip.start / dur) * w;
    const xPadEnd = (clip.end / dur) * w;

    // Background grid lines
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(31,27,22,0.08)";
    ctx.lineWidth = 1;
    const secsTick = dur > 300 ? 60 : dur > 90 ? 15 : dur > 30 ? 5 : 2;
    ctx.font = "11px IBM Plex Mono, ui-monospace, monospace";
    ctx.fillStyle = "rgba(31,27,22,0.5)";
    for (let t = 0; t <= dur; t += secsTick) {
      const x = (t / dur) * w;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      if (x < w - 42) ctx.fillText(fmtTime(t).replace(/\.0$/, ""), x + 4, 14);
    }

    // Center axis
    const mid = h / 2 + 4;
    ctx.strokeStyle = "rgba(31,27,22,0.14)";
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    // Waveform bars
    const peaks = clip.track.peaks || [];
    const maxAmp = h * 0.37;
    const barW = 2;
    const gap = 1;
    const step = barW + gap;
    if (peaks.length) {
      for (let x = 0; x < w; x += step) {
        const i0 = Math.floor((x / w) * peaks.length);
        const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil(((x + step) / w) * peaks.length)));
        let peak = 0;
        for (let k = i0; k < i1; k++) {
          if (peaks[k] > peak) peak = peaks[k];
        }
        const amp = Math.max(2, peak * maxAmp);
        const inside = x >= xStart && x <= xEnd;
        ctx.fillStyle = inside ? pal.wave : "rgba(108, 97, 84, 0.28)";
        ctx.fillRect(x, mid - amp, barW, amp * 2);
      }
    }

    // Dim trimmed-out areas outside the rendered cushioned span
    ctx.fillStyle = "rgba(214, 204, 187, 0.56)";
    if (xPadStart > 0) ctx.fillRect(0, 0, xPadStart, h);
    if (xPadEnd < w) ctx.fillRect(xPadEnd, 0, w - xPadEnd, h);

    // Draw visible cushion wings outside user's protected [coreStart, coreEnd]
    if (clip.padLeft > 0.05 && xStart > xPadStart) {
      ctx.fillStyle = "rgba(70, 99, 62, 0.14)";
      ctx.fillRect(xPadStart, 0, xStart - xPadStart, h);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "rgba(70, 99, 62, 0.65)";
      ctx.beginPath();
      ctx.moveTo(xPadStart, 0);
      ctx.lineTo(xPadStart, h);
      ctx.stroke();
      ctx.restore();
      if (xStart - xPadStart > 56) {
        ctx.fillStyle = "#46633e";
        ctx.font = "500 10px IBM Plex Mono, ui-monospace, monospace";
        ctx.fillText(`-${clip.padLeft.toFixed(1)}s`, xPadStart + 4, h - 8);
      }
    }
    if (clip.padRight > 0.05 && xPadEnd > xEnd) {
      ctx.fillStyle = "rgba(179, 98, 54, 0.16)";
      ctx.fillRect(xEnd, 0, xPadEnd - xEnd, h);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "rgba(179, 98, 54, 0.7)";
      ctx.beginPath();
      ctx.moveTo(xPadEnd, 0);
      ctx.lineTo(xPadEnd, h);
      ctx.stroke();
      ctx.restore();
      if (xPadEnd - xEnd > 56) {
        ctx.fillStyle = "#8f4924";
        ctx.font = "500 10px IBM Plex Mono, ui-monospace, monospace";
        ctx.fillText(`+${clip.padRight.toFixed(1)}s`, xEnd + 5, h - 8);
      }
    }

    // Highlight any overlap eating INTO the core range when cushion is off or track edge hit
    const coreOverlapOut = Math.max(0, clip.outXf - clip.padRight);
    if (coreOverlapOut > 0.05) {
      const xfW = (coreOverlapOut / dur) * w;
      const gx = ctx.createLinearGradient(xEnd - xfW, 0, xEnd, 0);
      gx.addColorStop(0, "rgba(179, 98, 54, 0.04)");
      gx.addColorStop(1, "rgba(179, 98, 54, 0.24)");
      ctx.fillStyle = gx;
      ctx.fillRect(Math.max(xStart, xEnd - xfW), 0, Math.min(xfW, xEnd - xStart), h);
      ctx.fillStyle = "#8f4924";
      ctx.font = "500 11px IBM Plex Mono, ui-monospace, monospace";
      if (xfW > 56) ctx.fillText(`Fade ${coreOverlapOut.toFixed(1)}s`, xEnd - xfW + 6, h - 8);
    }

    const coreOverlapIn = Math.max(0, clip.inXf - clip.padLeft);
    if (coreOverlapIn > 0.05) {
      const xfW = (coreOverlapIn / dur) * w;
      const gx = ctx.createLinearGradient(xStart, 0, xStart + xfW, 0);
      gx.addColorStop(0, "rgba(70, 99, 62, 0.22)");
      gx.addColorStop(1, "rgba(70, 99, 62, 0.04)");
      ctx.fillStyle = gx;
      ctx.fillRect(xStart, 0, Math.min(xfW, xEnd - xStart), h);
    }

    // Active range top/bottom border
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 2;
    ctx.strokeRect(xStart, 1, Math.max(2, xEnd - xStart), h - 2);

    // Trim handles (IN left, OUT right)
    drawTrimHandle(ctx, xStart, h, pal.solid, true);
    drawTrimHandle(ctx, xEnd, h, pal.solid, false);

    // Local playhead if currently inside this clip
    if (state.playhead >= clip.timelineStart && state.playhead <= clip.timelineEnd) {
      const srcTime = clip.start + (state.playhead - clip.timelineStart);
      const px = (srcTime / dur) * w;
      ctx.strokeStyle = "#1f1b16";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
    }
  }

  function drawTrimHandle(ctx, x, h, color, isLeft) {
    ctx.fillStyle = color;
    ctx.fillRect(x - 2, 0, 4, h);
    const tabW = 14;
    const tabH = 26;
    const tx = isLeft ? x - 2 : x - tabW + 2;
    const ty = h / 2 - tabH / 2;
    ctx.beginPath();
    ctx.roundRect(tx, ty, tabW, tabH, 4);
    ctx.fill();
    // Grip lines
    ctx.fillStyle = "#fbf8f2";
    const gx = tx + tabW / 2;
    ctx.fillRect(gx - 2, ty + 6, 1.5, tabH - 12);
    ctx.fillRect(gx + 0.5, ty + 6, 1.5, tabH - 12);
  }

  function updatePlayheadVisual() {
    const layout = computeLayout();
    const pxPerSec = getPxPerSec(layout.totalDuration);
    const x = state.playhead * pxPerSec;
    const ph = $("playhead");
    ph.style.left = `${x}px`;
    const inXf = layout.transitions.some((tr) => tr.duration > 0 && state.playhead >= tr.overlapStart && state.playhead <= tr.overlapEnd);
    ph.classList.toggle("in-xf", inXf);
    $("clockCurrent").textContent = fmtTime(state.playhead);

    // Redraw trim canvas playhead efficiently only if clip selected & playing
    if (state.selectedClipId) drawTrimCanvas();
  }

  function updateTransportUI() {
    const layout = computeLayout();
    const playBtn = $("btnPlayPause");
    playBtn.classList.toggle("playing", state.isPlaying);
    $("npDot").classList.toggle("playing", state.isPlaying);
    $("btnLoop").classList.toggle("active", state.loop);
    if (!state.isPlaying) updateBeatBars();

    if (!layout.clips.length) {
      $("npTitle").textContent = "No clips loaded";
      $("npSub").innerHTML = '<kbd>Space</kbd> play <kbd>←</kbd><kbd>→</kbd> skip';
      return;
    }

    // Find active clip(s) at playhead (shows blend when inside a crossfade!)
    const active = layout.clips.filter((c) => state.playhead >= c.timelineStart && state.playhead <= c.timelineEnd);
    if (active.length >= 2) {
      $("npTitle").textContent = `${active[0].track.title} → ${active[1].track.title}`;
      $("npSub").textContent = state.isPlaying ? "Crossfading" : "Paused in transition";
    } else if (active.length === 1) {
      $("npTitle").textContent = active[0].track.title;
      $("npSub").textContent = state.isPlaying ? "Playing" : "Ready";
    } else {
      $("npTitle").textContent = layout.clips[0].track.title;
      $("npSub").textContent = "Ready";
    }
  }

  // ---------- Timeline Mutations ----------
  function moveClip(fromIdx, toIdx) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    const [item] = state.clips.splice(fromIdx, 1);
    state.clips.splice(toIdx, 0, item);
    syncTransitionsArray();
    saveProject();
    if (state.isPlaying) startPlayback(state.playhead, null);
    renderAll();
  }

  function removeClip(idx) {
    const [removed] = state.clips.splice(idx, 1);
    syncTransitionsArray();
    if (removed && state.selectedClipId === removed.clipId) {
      state.selectedClipId = state.clips[Math.min(idx, state.clips.length - 1)]?.clipId || null;
    }
    closeXfPopover();
    saveProject();
    if (!state.clips.length) stopPlayback();
    else if (state.isPlaying) startPlayback(Math.min(state.playhead, computeLayout().totalDuration), null);
    renderAll();
  }

  function duplicateSelectedClip() {
    const idx = state.clips.findIndex((c) => c.clipId === state.selectedClipId);
    if (idx === -1) return;
    const src = state.clips[idx];
    const copy = { ...src, clipId: uid(), colorIdx: (src.colorIdx + 1) % PALETTE.length };
    state.clips.splice(idx + 1, 0, copy);
    syncTransitionsArray();
    state.selectedClipId = copy.clipId;
    saveProject();
    renderAll();
    toast("Clip duplicated", "success");
  }

  function updateSelectedClip(patch, restartIfPlaying = false) {
    const idx = state.clips.findIndex((c) => c.clipId === state.selectedClipId);
    if (idx === -1) return;
    const c = state.clips[idx];
    const track = state.tracks.get(c.id);
    if (!track) return;
    Object.assign(c, patch);
    c.start = clamp(c.start, 0, Math.max(0, track.duration - 0.1));
    c.end = clamp(c.end, c.start + 0.1, track.duration);
    c.volume = clamp(c.volume, 0, 1.5);
    c.fadeIn = clamp(c.fadeIn, 0, 10);
    c.fadeOut = clamp(c.fadeOut, 0, 10);
    saveProject();
    renderTimeline();
    renderSequenceStrip();
    renderInspector();
    if (restartIfPlaying && state.isPlaying) {
      startPlayback(state.playhead, null);
    }
  }

  // ---------- Transition Popover ----------
  function renderXfCurveSvg(duration, curve) {
    if (duration <= 0) {
      return `<svg viewBox="0 0 200 44">
        <polyline class="xf-draw" points="0,8 100,8 100,38 200,38" fill="none" stroke="#46633e" stroke-width="2"/>
        <polyline class="xf-draw" points="0,38 100,38 100,8 200,8" fill="none" stroke="#b36236" stroke-width="2"/>
      </svg>`;
    }
    const ptsOut = [];
    const ptsIn = [];
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const [gOut, gIn] = fadeGains(t, curve);
      const x = (t * 200).toFixed(1);
      ptsOut.push(`${x},${(38 - gOut * 30).toFixed(1)}`);
      ptsIn.push(`${x},${(38 - gIn * 30).toFixed(1)}`);
    }
    return `<svg viewBox="0 0 200 44">
      <line x1="0" y1="38" x2="200" y2="38" stroke="rgba(31,27,22,0.12)" stroke-width="1"/>
      <polyline class="xf-draw" points="${ptsOut.join(" ")}" fill="none" stroke="#46633e" stroke-width="2" stroke-linecap="round"/>
      <polyline class="xf-draw" points="${ptsIn.join(" ")}" fill="none" stroke="#b36236" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }

  function renderCushionNote(tr) {
    const el = $("xfCushionNote");
    if (!el || !tr) return;
    if (tr.duration <= 0) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    if (!state.cushion) {
      el.className = "xf-cushion-note off";
      el.textContent = "Cushion off: crossfade overlaps your selected start and end times.";
      return;
    }
    const leftShort = Math.max(0, tr.duration - (tr.padLeft || 0));
    const rightShort = Math.max(0, tr.duration - (tr.padRight || 0));
    if (leftShort < 0.05 && rightShort < 0.05) {
      el.className = "xf-cushion-note";
      el.textContent = `Protected: ${tr.duration.toFixed(1)}s cushion added outside both clips so selected lines stay untouched.`;
    } else {
      el.className = "xf-cushion-note warn";
      const parts = [];
      if (leftShort >= 0.05) parts.push(`${leftShort.toFixed(1)}s overlaps clip A end`);
      if (rightShort >= 0.05) parts.push(`${rightShort.toFixed(1)}s overlaps clip B start`);
      el.textContent = `Track edge reached: ${parts.join(", ")}.`;
    }
  }

  function openXfPopover(idx, anchorEl) {
    const layout = computeLayout();
    if (idx < 0 || idx >= layout.transitions.length) return;
    state.activeXfIndex = idx;
    const tr = state.transitions[idx];
    const leftClip = layout.clips[idx];
    const rightClip = layout.clips[idx + 1];

    $("xfPopTitle").textContent = `Transition ${idx + 1}`;
    $("xfPopSub").textContent = `${leftClip.track.title} → ${rightClip.track.title}`;
    $("xfDurSlider").value = String(tr.duration);
    $("xfDurVal").textContent = tr.duration > 0 ? `${tr.duration.toFixed(1)}s` : "Cut";
    $("xfCurveVisual").innerHTML = renderXfCurveSvg(tr.duration, tr.curve);
    renderCushionNote(layout.transitions[idx]);

    document.querySelectorAll("#transitionPopover .chip").forEach((ch) => {
      ch.classList.toggle("active", Math.abs(Number(ch.dataset.xf) - tr.duration) < 0.05);
    });
    document.querySelectorAll("#curveGrid .curve-opt").forEach((opt) => {
      opt.classList.toggle("active", opt.dataset.curve === tr.curve);
    });

    const pop = $("transitionPopover");
    pop.hidden = false;
    const r = anchorEl.getBoundingClientRect();
    const popW = 296;
    const popH = pop.offsetHeight || 310;
    let left = r.left + r.width / 2 - popW / 2;
    let top = r.bottom + 8;
    left = clamp(left, 12, window.innerWidth - popW - 12);
    if (top + popH > window.innerHeight - 80) {
      top = Math.max(72, r.top - popH - 8);
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function closeXfPopover() {
    $("transitionPopover").hidden = true;
    state.activeXfIndex = null;
  }

  function updateActiveXf(patch) {
    if (state.activeXfIndex === null) return;
    const tr = state.transitions[state.activeXfIndex];
    if (!tr) return;
    Object.assign(tr, patch);
    tr.duration = clamp(Number(tr.duration) || 0, 0, 15);
    $("xfDurSlider").value = String(tr.duration);
    $("xfDurVal").textContent = tr.duration > 0 ? `${tr.duration.toFixed(1)}s` : "Cut";
    $("xfCurveVisual").innerHTML = renderXfCurveSvg(tr.duration, tr.curve);
    document.querySelectorAll("#transitionPopover .chip").forEach((ch) => {
      ch.classList.toggle("active", Math.abs(Number(ch.dataset.xf) - tr.duration) < 0.05);
    });
    document.querySelectorAll("#curveGrid .curve-opt").forEach((opt) => {
      opt.classList.toggle("active", opt.dataset.curve === tr.curve);
    });
    saveProject();
    renderTimeline();
    renderSequenceStrip();
    drawTrimCanvas();
    const updatedLayout = computeLayout();
    renderCushionNote(updatedLayout.transitions[state.activeXfIndex]);
  }

  // ---------- Jobs & Importing ----------
  function createUrlRow(url = "", start = "", end = "") {
    const row = document.createElement("div");
    row.className = "url-row";
    row.innerHTML = `
      <input type="text" class="url-link-input" spellcheck="false" placeholder="https://www.youtube.com/watch?v=..." value="${escapeHtml(url)}" />
      <input type="text" class="url-time-input url-start-input" placeholder="0:00" value="${escapeHtml(start)}" title="Optional start time (e.g. 0:30 or 45)" />
      <input type="text" class="url-time-input url-end-input" placeholder="Full" value="${escapeHtml(end)}" title="Optional end time (e.g. 1:45 or 105)" />
      <button type="button" class="url-row-remove" title="Remove link">×</button>
    `;

    const linkInput = row.querySelector(".url-link-input");
    const updateRowRemoveState = () => {
      const rows = $("urlRowsList").querySelectorAll(".url-row");
      rows.forEach((r) => {
        const btn = r.querySelector(".url-row-remove");
        if (btn) btn.disabled = rows.length <= 1;
      });
      updateDetectedCount();
    };

    // Smart paste: if multiple YouTube links are pasted into one row, split them into rows!
    linkInput.addEventListener("paste", (e) => {
      const pasted = (e.clipboardData || window.clipboardData)?.getData("text") || "";
      const parsedItems = parseBulkLines(pasted);
      if (parsedItems.length > 1 || (parsedItems.length === 1 && (parsedItems[0].start || parsedItems[0].end))) {
        e.preventDefault();
        linkInput.value = parsedItems[0].url;
        if (parsedItems[0].start) row.querySelector(".url-start-input").value = parsedItems[0].start;
        if (parsedItems[0].end) row.querySelector(".url-end-input").value = parsedItems[0].end;
        let anchor = row;
        for (let k = 1; k < parsedItems.length; k++) {
          const nextRow = createUrlRow(parsedItems[k].url, parsedItems[k].start, parsedItems[k].end);
          anchor.after(nextRow);
          anchor = nextRow;
        }
        updateRowRemoveState();
      }
    });

    linkInput.addEventListener("input", updateDetectedCount);
    row.querySelectorAll("input").forEach((inp) => {
      inp.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitYoutubeUrls();
      });
    });
    row.querySelector(".url-row-remove").addEventListener("click", () => {
      row.remove();
      updateRowRemoveState();
    });
    return row;
  }

  function ensureUrlRows(count = 1) {
    const list = $("urlRowsList");
    while (list.children.length < count) {
      list.appendChild(createUrlRow());
    }
    const rows = list.querySelectorAll(".url-row");
    rows.forEach((r) => {
      const btn = r.querySelector(".url-row-remove");
      if (btn) btn.disabled = rows.length <= 1;
    });
  }

  function parseBulkLines(text) {
    const results = [];
    const timePat = /^\d+(?::\d+){0,2}(?:\.\d+)?$/;
    const rangePat = /^(\d+(?::\d+){0,2}(?:\.\d+)?)\s*[-–]\s*(\d+(?::\d+){0,2}(?:\.\d+)?)$/;
    for (const rawLine of String(text || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const tokens = line.split(/[\s,|]+/).map((t) => t.trim().replace(/^["'<>]+|["'<>]+$/g, "")).filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        let tok = tokens[i];
        if (!/^https?:\/\//i.test(tok) && /(youtube\.com|youtu\.be|music\.youtube\.com)\//i.test(tok)) {
          tok = "https://" + tok;
        }
        let isYt = false;
        try {
          const u = new URL(tok);
          const h = u.hostname.toLowerCase();
          isYt = ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"].includes(h);
        } catch (_) {}
        if (isYt) {
          let start = "";
          let end = "";
          if (i + 1 < tokens.length) {
            const mr = tokens[i + 1].match(rangePat);
            if (mr) {
              start = mr[1];
              end = mr[2];
              i += 1;
            } else if (timePat.test(tokens[i + 1])) {
              start = tokens[i + 1];
              i += 1;
              if (i + 1 < tokens.length && timePat.test(tokens[i + 1])) {
                end = tokens[i + 1];
                i += 1;
              }
            }
          }
          results.push({ url: tok, start, end });
        }
      }
    }
    return results;
  }

  function setImportMode(mode) {
    state.importMode = mode;
    const isRows = mode === "rows";
    $("btnModeRows").classList.toggle("active", isRows);
    $("btnModeBulk").classList.toggle("active", !isRows);
    $("urlRowsWrap").hidden = !isRows;
    $("btnAddUrlRow").hidden = !isRows;
    $("urlBulkWrap").hidden = isRows;
    updateDetectedCount();
  }

  function updateDetectedCount() {
    if (state.importMode === "rows") {
      const filled = [...$("urlRowsList").querySelectorAll(".url-link-input")].filter((inp) => countYoutubeUrls(inp.value) > 0).length;
      $("urlDetectedHint").textContent = filled > 0 ? `${filled} link${filled === 1 ? "" : "s"} ready` : "";
    } else {
      const items = parseBulkLines($("youtubeUrlsInput").value);
      $("urlDetectedHint").textContent = items.length > 0 ? `${items.length} link${items.length === 1 ? "" : "s"} detected` : "";
    }
  }

  function renderJobs() {
    const container = $("jobsContainer");
    const list = $("jobsList");
    if (!state.jobs.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    list.innerHTML = "";
    for (const j of state.jobs) {
      const card = document.createElement("div");
      card.className = `job-card ${j.status === "error" ? "error" : j.status === "ready" ? "ready" : ""}`;
      card.innerHTML = `
        <div class="job-top">
          <span class="job-title" title="${escapeHtml(j.title || j.url)}">${escapeHtml(j.title || j.url)}</span>
          <span class="job-pct">${j.status === "error" ? "Error" : `${j.progress || 0}%`}</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${j.status === "error" ? 100 : (j.progress || 5)}%"></div></div>
        <div class="job-status-msg" title="${escapeHtml(j.message || "")}">${escapeHtml(j.message || j.status)}</div>
      `;
      list.appendChild(card);
    }
  }

  async function pollJobsOnce() {
    try {
      const res = await fetch(apiUrl("/api/jobs"));
      if (!res.ok) return;
      const data = await res.json();
      state.jobs = data.jobs || [];
      let addedNew = false;
      for (const j of state.jobs) {
        if (j.status === "ready" && j.track && !state.seenJobTracks.has(j.id)) {
          state.seenJobTracks.add(j.id);
          const reqStart = j.requestedStart ?? j.track.requestedStart ?? null;
          const reqEnd = j.requestedEnd ?? j.track.requestedEnd ?? null;
          addTrackToTimeline(j.track, false, reqStart, reqEnd, {
            batchId: j.batchId || null,
            batchOrder: j.batchOrder ?? null,
          });
          const trimNote = (reqStart !== null || reqEnd !== null)
            ? ` (trimmed ${fmtTime(reqStart || 0)} → ${reqEnd !== null ? fmtTime(reqEnd) : fmtTime(j.track.duration)})`
            : "";
          toast(`Added "${j.track.title}"${trimNote}`, "success");
          addedNew = true;
        }
      }
      renderJobs();
      const hasActive = state.jobs.some((j) => !["ready", "error"].includes(j.status));
      if (hasActive) {
        schedulePoll();
      } else {
        state.pollTimer = null;
        if (addedNew) renderAll();
      }
    } catch (_) {
      schedulePoll();
    }
  }

  function schedulePoll() {
    if (state.pollTimer) return;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      pollJobsOnce();
    }, 900);
  }

  async function submitYoutubeUrls() {
    let payload = null;
    if (state.importMode === "rows") {
      const rows = [...$("urlRowsList").querySelectorAll(".url-row")];
      const items = [];
      for (let idx = 0; idx < rows.length; idx++) {
        const url = rows[idx].querySelector(".url-link-input").value.trim();
        const startStr = rows[idx].querySelector(".url-start-input").value.trim();
        const endStr = rows[idx].querySelector(".url-end-input").value.trim();
        if (!url) continue;
        const startVal = startStr ? parseTime(startStr) : null;
        const endVal = endStr ? parseTime(endStr) : null;
        if (startStr && !Number.isFinite(startVal)) {
          toast(`Row #${idx + 1}: Invalid start time "${startStr}" (use MM:SS or seconds)`, "error");
          return;
        }
        if (endStr && !Number.isFinite(endVal)) {
          toast(`Row #${idx + 1}: Invalid end time "${endStr}" (use MM:SS or seconds)`, "error");
          return;
        }
        if (startVal !== null && endVal !== null && endVal <= startVal) {
          toast(`Row #${idx + 1}: End time must be greater than Start time.`, "error");
          return;
        }
        items.push({ url, start: startVal, end: endVal });
      }
      if (!items.length) {
        toast("Paste one or more YouTube links first.", "error");
        return;
      }
      payload = { items };
    } else {
      const raw = $("youtubeUrlsInput").value.trim();
      if (!raw) {
        toast("Paste one or more YouTube links first.", "error");
        return;
      }
      payload = { text: raw };
    }

    const btn = $("btnFetchUrls");
    btn.disabled = true;
    try {
      const res = await fetch(apiUrl("/api/fetch"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to queue links");
      if (state.importMode === "rows") {
        $("urlRowsList").innerHTML = "";
        ensureUrlRows(1);
      } else {
        $("youtubeUrlsInput").value = "";
      }
      $("urlDetectedHint").textContent = "";
      toast(`Queued ${data.jobs.length} YouTube song${data.jobs.length === 1 ? "" : "s"} for download`);
      pollJobsOnce();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function uploadLocalFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    for (const file of files) {
      toast(`Importing "${file.name}"…`);
      try {
        const res = await fetch(apiUrl(`/api/upload?filename=${encodeURIComponent(file.name)}`), {
          method: "POST",
          body: file,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Upload failed");
        addTrackToTimeline(data.track, true);
        toast(`Imported "${data.track.title}"`, "success");
      } catch (err) {
        toast(`Failed "${file.name}": ${err.message}`, "error");
      }
    }
  }

  // ---------- Export & Library Modals ----------
  function openExportModal() {
    const layout = computeLayout();
    if (!layout.clips.length) return;
    const xfCount = layout.transitions.filter((t) => t.duration > 0).length;
    const cushionNote = state.cushion && xfCount > 0 ? "  ·  cushion on" : "";
    $("exportSummary").textContent = `${layout.clips.length} songs  ·  ${fmtTime(layout.totalDuration)} total  ·  ${xfCount} crossfade${xfCount === 1 ? "" : "s"}${cushionNote}`;
    $("exportResult").hidden = true;
    $("exportError").hidden = true;
    $("btnStartExport").disabled = false;
    $("btnStartExport").textContent = "Render & Download";
    $("exportModal").hidden = false;
  }

  async function runExport() {
    const layout = computeLayout();
    if (!layout.clips.length) return;

    const btn = $("btnStartExport");
    btn.disabled = true;
    btn.textContent = "Rendering…";
    $("exportResult").hidden = true;
    $("exportError").hidden = true;

    const payload = {
      title: $("exportTitle").value.trim() || "Merged_Mix",
      format: $("exportFormat").value,
      bitrate: $("exportBitrate").value,
      normalize: $("exportNormalize").checked,
      cushion: state.cushion,
      clips: state.clips.map((c) => ({
        id: c.id,
        start: c.start,
        end: c.end,
        volume: c.volume,
        fadeIn: c.fadeIn,
        fadeOut: c.fadeOut,
      })),
      transitions: state.transitions.map((t) => ({
        duration: t.duration,
        curve: t.curve,
      })),
    };

    try {
      const res = await fetch(apiUrl("/api/export"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Export failed");

      const dlUrl = apiUrl(data.downloadUrl);
      const resultBox = $("exportResult");
      resultBox.innerHTML = `
        <div><strong>Ready:</strong> ${escapeHtml(data.filename)} (${fmtTime(data.duration)} · ${fmtBytes(data.sizeBytes)} · ${data.bitrate})</div>
        <audio controls preload="metadata" src="${dlUrl}"></audio>
        <a class="btn btn-primary w-full" href="${dlUrl}?download=1" download="${escapeHtml(data.filename)}">Download ${data.format.toUpperCase()}</a>
      `;
      resultBox.hidden = false;
      toast("Mix rendered", "success");
    } catch (err) {
      $("exportError").textContent = err.message;
      $("exportError").hidden = false;
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Render Again";
    }
  }

  function openLibraryModal() {
    const list = $("libraryList");
    list.innerHTML = "";
    const tracks = [...state.tracks.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!tracks.length) {
      list.innerHTML = '<div class="inspector-empty">No songs imported yet.</div>';
    } else {
      for (const t of tracks) {
        const item = document.createElement("div");
        item.className = "lib-item";
        item.innerHTML = `
          <div class="lib-info">
            <div class="lib-title">${escapeHtml(t.title)}</div>
            <div class="lib-meta">${t.sourceType === "youtube" ? "YouTube" : "Local"} · ${fmtTime(t.duration)}${t.author ? ` · ${escapeHtml(t.author)}` : ""}</div>
          </div>
          <div class="lib-actions">
            <button class="btn btn-primary btn-sm" data-lib-add="${t.id}">Add to timeline</button>
            <button class="btn btn-ghost btn-sm danger-hover" data-lib-del="${t.id}">Delete</button>
          </div>
        `;
        item.querySelector("[data-lib-add]").addEventListener("click", () => {
          addTrackToTimeline(t, true);
          toast(`Added "${t.title}"`, "success");
          $("libraryModal").hidden = true;
        });
        item.querySelector("[data-lib-del]").addEventListener("click", async () => {
          await fetch(apiUrl(`/api/tracks/${t.id}`), { method: "DELETE" });
          state.tracks.delete(t.id);
          state.buffers.delete(t.id);
          state.clips = state.clips.filter((c) => c.id !== t.id);
          syncTransitionsArray();
          if (!state.clips.some((c) => c.clipId === state.selectedClipId)) {
            state.selectedClipId = state.clips[0]?.clipId || null;
          }
          $("libraryCount").textContent = String(state.tracks.size);
          saveProject();
          openLibraryModal();
          renderAll();
          toast(`Deleted "${t.title}"`);
        });
        list.appendChild(item);
      }
    }
    $("libraryModal").hidden = false;
  }

  function computeProjectDuration(proj) {
    const clips = Array.isArray(proj?.clips) ? proj.clips : [];
    const transitions = Array.isArray(proj?.transitions) ? proj.transitions : [];
    let total = 0;
    for (let i = 0; i < clips.length; i++) {
      const len = Math.max(0.1, (Number(clips[i].end) || 0) - (Number(clips[i].start) || 0));
      const xf = i > 0 && transitions[i - 1] ? Math.max(0, Number(transitions[i - 1].duration) || 0) : 0;
      total += Math.max(0, len - xf);
    }
    return total;
  }

  function fmtRelativeTime(ts) {
    if (!Number.isFinite(ts)) return "Just now";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "Just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return new Date(ts).toLocaleDateString();
  }

  function openProjectsModal() {
    saveProject();
    const active = getActiveProject();
    if (active) {
      $("activeProjectName").textContent = active.name;
      const clipCount = (active.clips || []).length;
      const dur = computeProjectDuration(active);
      $("activeProjectMeta").textContent = `${clipCount} clip${clipCount === 1 ? "" : "s"} · ${fmtTime(dur)}`;
      $("saveAsProjectInput").placeholder = `${active.name} (Copy)`;
    }

    const list = $("projectsList");
    list.innerHTML = "";
    const sorted = [...state.projects].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const p of sorted) {
      const isActive = p.id === state.activeProjectId;
      const clipCount = Array.isArray(p.clips) ? p.clips.length : 0;
      const dur = computeProjectDuration(p);
      const item = document.createElement("div");
      item.className = "lib-item";
      item.innerHTML = `
        <div class="lib-info">
          <div class="lib-title">${escapeHtml(p.name)}${isActive ? '<span class="project-badge-active">Active</span>' : ""}</div>
          <div class="lib-meta">${clipCount} clip${clipCount === 1 ? "" : "s"} · ${fmtTime(dur)} · Updated ${fmtRelativeTime(p.updatedAt)}</div>
        </div>
        <div class="lib-actions">
          ${isActive ? "" : `<button class="btn btn-primary btn-sm" data-proj-open="${p.id}">Open</button>`}
          <button class="btn btn-ghost btn-sm" data-proj-rename="${p.id}">Rename</button>
          <button class="btn btn-ghost btn-sm danger-hover" data-proj-del="${p.id}">Delete</button>
        </div>
      `;
      const openBtn = item.querySelector("[data-proj-open]");
      if (openBtn) {
        openBtn.addEventListener("click", () => switchToProject(p.id));
      }
      item.querySelector("[data-proj-rename]").addEventListener("click", () => renameProject(p.id));
      item.querySelector("[data-proj-del]").addEventListener("click", () => deleteProject(p.id));
      list.appendChild(item);
    }
    $("projectsModal").hidden = false;
  }

  function saveAsNewProject(rawName) {
    saveProject();
    const active = getActiveProject();
    const name = String(rawName || "").trim() || `${active?.name || "Untitled mix"} (Copy)`;
    const copy = {
      id: `proj_${uid()}`,
      name,
      updatedAt: Date.now(),
      ...snapshotProjectPayload(),
    };
    state.projects.unshift(copy);
    state.activeProjectId = copy.id;
    saveProjectsStore();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotProjectPayload())); } catch (_) {}
    updateProjectsBadge();
    $("saveAsProjectInput").value = "";
    openProjectsModal();
    toast(`Saved as "${name}"`, "success");
  }

  function createNewProject() {
    saveProject();
    const fresh = {
      id: `proj_${uid()}`,
      name: nextUntitledName(),
      updatedAt: Date.now(),
      clips: [],
      transitions: [],
      defaultCrossfade: state.defaultCrossfade,
      defaultCurve: state.defaultCurve,
      cushion: state.cushion,
    };
    state.projects.unshift(fresh);
    state.activeProjectId = fresh.id;
    applyProjectData(fresh, { warnMissingTracks: false });
    saveProjectsStore();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotProjectPayload())); } catch (_) {}
    updateProjectsBadge();
    state.importerManuallyOpen = true;
    $("projectsModal").hidden = true;
    renderAll();
    toast(`Created "${fresh.name}"`, "success");
  }

  function switchToProject(projectId) {
    if (projectId === state.activeProjectId) return;
    saveProject();
    const target = state.projects.find((p) => p.id === projectId);
    if (!target) return;
    state.activeProjectId = target.id;
    applyProjectData(target, { warnMissingTracks: true });
    saveProjectsStore();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotProjectPayload())); } catch (_) {}
    updateProjectsBadge();
    $("projectsModal").hidden = true;
    renderAll();
    toast(`Opened "${target.name}"`, "success");
  }

  function renameProject(projectId) {
    const proj = state.projects.find((p) => p.id === projectId);
    if (!proj) return;
    const next = window.prompt("Project name", proj.name);
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed) return;
    proj.name = trimmed;
    proj.updatedAt = Date.now();
    saveProjectsStore();
    updateProjectsBadge();
    openProjectsModal();
    toast(`Renamed to "${trimmed}"`);
  }

  function deleteProject(projectId) {
    const proj = state.projects.find((p) => p.id === projectId);
    if (!proj) return;
    const wasActive = projectId === state.activeProjectId;
    state.projects = state.projects.filter((p) => p.id !== projectId);
    if (!state.projects.length) {
      const fresh = {
        id: `proj_${uid()}`,
        name: "Untitled mix",
        updatedAt: Date.now(),
        clips: [],
        transitions: [],
        defaultCrossfade: state.defaultCrossfade,
        defaultCurve: state.defaultCurve,
        cushion: state.cushion,
      };
      state.projects.push(fresh);
      state.activeProjectId = fresh.id;
      applyProjectData(fresh, { warnMissingTracks: false });
      renderAll();
    } else if (wasActive) {
      state.activeProjectId = state.projects[0].id;
      applyProjectData(state.projects[0], { warnMissingTracks: true });
      renderAll();
    }
    saveProjectsStore();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotProjectPayload())); } catch (_) {}
    updateProjectsBadge();
    openProjectsModal();
    toast(`Deleted "${proj.name}"`);
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[m]));
  }

  function syncCushionCheckboxes() {
    if ($("toggleCushion")) $("toggleCushion").checked = state.cushion;
    if ($("importCushionCheck")) $("importCushionCheck").checked = state.cushion;
  }

  function setCushionEnabled(enabled) {
    state.cushion = Boolean(enabled);
    syncCushionCheckboxes();
    saveProject();
    renderAll();
    if (state.isPlaying) startPlayback(state.playhead, null);
    toast(state.cushion ? "Crossfade cushion on: selected start/end lines stay untouched" : "Crossfade cushion off: transitions overlap selected ranges");
  }

  // ---------- Event Bindings ----------
  function bindEvents() {
    // Importer
    ensureUrlRows(1);
    $("btnModeRows").addEventListener("click", () => setImportMode("rows"));
    $("btnModeBulk").addEventListener("click", () => setImportMode("bulk"));
    $("btnAddUrlRow").addEventListener("click", () => {
      const row = createUrlRow();
      $("urlRowsList").appendChild(row);
      ensureUrlRows(1);
      row.querySelector(".url-link-input").focus();
    });
    $("youtubeUrlsInput").addEventListener("input", updateDetectedCount);
    $("youtubeUrlsInput").addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        submitYoutubeUrls();
      }
    });
    $("btnFetchUrls").addEventListener("click", submitYoutubeUrls);
    $("btnClearUrls").addEventListener("click", () => {
      if (state.importMode === "rows") {
        $("urlRowsList").innerHTML = "";
        ensureUrlRows(1);
      } else {
        $("youtubeUrlsInput").value = "";
      }
      $("urlDetectedHint").textContent = "";
    });
    $("btnToggleImporter").addEventListener("click", () => {
      const p = $("importerPanel");
      p.hidden = !p.hidden;
      state.importerManuallyOpen = !p.hidden;
      if (!p.hidden) $("youtubeUrlsInput").focus();
    });
    $("btnHideImporter").addEventListener("click", () => {
      $("importerPanel").hidden = true;
      state.importerManuallyOpen = false;
    });
    if ($("btnConnectApi")) {
      $("btnConnectApi").addEventListener("click", async () => {
        const raw = ($("inputApiBase")?.value || "").trim().replace(/\/+$/, "");
        if (!raw) {
          toast("Paste your backend server URL first (e.g. https://sonora-song-editor.onrender.com)", "error");
          return;
        }
        state.apiBase = raw;
        try { localStorage.setItem(API_STORAGE_KEY, raw); } catch (_) {}
        const ok = await loadSystemStatus();
        if (ok) {
          await loadTracksLibrary();
          renderAll();
          toast("Connected to audio backend", "success");
        } else {
          toast("Could not reach /api/status at that URL", "error");
        }
      });
    }

    $("btnClearDoneJobs").addEventListener("click", async () => {
      await fetch(apiUrl("/api/jobs/clear"), { method: "POST" });
      pollJobsOnce();
    });

    // Local Upload & Dropzone
    const triggerUpload = () => $("fileInput").click();
    $("btnUploadTrigger").addEventListener("click", triggerUpload);
    $("dropzone").addEventListener("click", triggerUpload);
    $("dropzone").addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); triggerUpload(); }
    });
    $("fileInput").addEventListener("change", (e) => {
      uploadLocalFiles(e.target.files);
      e.target.value = "";
    });
    ["dragenter", "dragover"].forEach((ev) => {
      $("dropzone").addEventListener(ev, (e) => {
        e.preventDefault();
        $("dropzone").classList.add("drag-over");
      });
    });
    ["dragleave", "drop"].forEach((ev) => {
      $("dropzone").addEventListener(ev, (e) => {
        e.preventDefault();
        $("dropzone").classList.remove("drag-over");
      });
    });
    $("dropzone").addEventListener("drop", (e) => {
      uploadLocalFiles(e.dataTransfer.files);
    });

    // Global Crossfade controls
    $("globalCrossfadeSlider").addEventListener("input", (e) => {
      const val = Number(e.target.value);
      state.defaultCrossfade = val;
      $("globalCrossfadeVal").textContent = val > 0 ? `${val.toFixed(1)}s` : "Cut";
    });
    $("globalCrossfadeCurve").addEventListener("change", (e) => {
      state.defaultCurve = e.target.value;
    });
    $("btnApplyGlobalCrossfade").addEventListener("click", () => {
      state.transitions.forEach((tr) => {
        tr.duration = state.defaultCrossfade;
        tr.curve = state.defaultCurve;
      });
      saveProject();
      renderTimeline();
      renderSequenceStrip();
      drawTrimCanvas();
      if (state.isPlaying) startPlayback(state.playhead, null);
      toast(`Applied ${state.defaultCrossfade.toFixed(1)}s ${CURVE_LABELS[state.defaultCurve]} crossfade to all transitions`, "success");
    });
    $("toggleCushion").addEventListener("change", (e) => setCushionEnabled(e.target.checked));
    $("importCushionCheck").addEventListener("change", (e) => setCushionEnabled(e.target.checked));

    // Zoom
    document.querySelectorAll(".zoom-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".zoom-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.zoomMode = btn.dataset.zoom === "fit" ? "fit" : Number(btn.dataset.zoom);
        renderTimeline();
        updatePlayheadVisual();
      });
    });

    $("btnClearTimeline").addEventListener("click", () => {
      if (!state.clips.length) return;
      stopPlayback();
      state.clips = [];
      state.transitions = [];
      state.selectedClipId = null;
      closeXfPopover();
      saveProject();
      renderAll();
      toast("Timeline cleared");
    });

    // Timeline Ruler scrubbing
    const rulerSeek = (clientX) => {
      const layout = computeLayout();
      const rect = $("timeRuler").getBoundingClientRect();
      const pxPerSec = getPxPerSec(layout.totalDuration);
      const t = (clientX - rect.left) / pxPerSec;
      seekTo(t);
    };
    $("timeRuler").addEventListener("pointerdown", (e) => {
      state.rulerDragging = true;
      rulerSeek(e.clientX);
    });
    window.addEventListener("pointermove", (e) => {
      if (state.rulerDragging) rulerSeek(e.clientX);
      if (state.trimDrag) handleTrimPointerMove(e);
    });
    window.addEventListener("pointerup", () => {
      state.rulerDragging = false;
      if (state.trimDrag) {
        state.trimDrag = null;
        $("trimTooltip").hidden = true;
        if (state.isPlaying) startPlayback(state.playhead, null);
      }
    });

    // Waveform Trim Canvas interactions
    $("waveformWrap").addEventListener("pointerdown", (e) => {
      const info = getSelectedClipLayout();
      if (!info) return;
      const { clip } = info;
      const rect = $("waveformWrap").getBoundingClientRect();
      const x = e.clientX - rect.left;
      const dur = clip.track.duration;
      const xStart = (clip.coreStart / dur) * rect.width;
      const xEnd = (clip.coreEnd / dur) * rect.width;

      let mode = "seek";
      if (Math.abs(x - xStart) <= 14) mode = "start";
      else if (Math.abs(x - xEnd) <= 14) mode = "end";

      state.trimDrag = { mode, rect };
      handleTrimPointerMove(e);
    });

    // Inspector inputs
    $("inputStartTime").addEventListener("change", (e) => {
      const info = getSelectedClipLayout();
      if (!info) return;
      const t = parseTime(e.target.value);
      if (Number.isFinite(t)) updateSelectedClip({ start: Math.min(t, info.clip.coreEnd - 0.1) }, true);
      else e.target.value = fmtTime(info.clip.coreStart);
    });
    $("inputEndTime").addEventListener("change", (e) => {
      const info = getSelectedClipLayout();
      if (!info) return;
      const t = parseTime(e.target.value);
      if (Number.isFinite(t)) updateSelectedClip({ end: Math.max(t, info.clip.coreStart + 0.1) }, true);
      else e.target.value = fmtTime(info.clip.coreEnd);
    });
    document.querySelectorAll("[data-nudge]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const info = getSelectedClipLayout();
        if (!info) return;
        const delta = Number(btn.dataset.delta);
        if (btn.dataset.nudge === "start") {
          updateSelectedClip({ start: clamp(info.clip.coreStart + delta, 0, info.clip.coreEnd - 0.1) }, true);
        } else {
          updateSelectedClip({ end: clamp(info.clip.coreEnd + delta, info.clip.coreStart + 0.1, info.clip.track.duration) }, true);
        }
      });
    });
    $("btnSetStartNow").addEventListener("click", () => {
      const info = getSelectedClipLayout();
      if (!info) return;
      const localSec = info.clip.start + clamp(state.playhead - info.clip.timelineStart, 0, info.clip.length);
      updateSelectedClip({ start: Math.min(localSec, info.clip.coreEnd - 0.1) }, true);
    });
    $("btnSetEndNow").addEventListener("click", () => {
      const info = getSelectedClipLayout();
      if (!info) return;
      const localSec = info.clip.start + clamp(state.playhead - info.clip.timelineStart, 0, info.clip.length);
      updateSelectedClip({ end: Math.max(localSec, info.clip.coreStart + 0.1) }, true);
    });
    $("sliderClipVolume").addEventListener("input", (e) => {
      const pct = Number(e.target.value);
      $("valClipVolume").textContent = `${pct}%`;
      updateSelectedClip({ volume: pct / 100 }, false);
    });
    $("sliderClipVolume").addEventListener("change", () => {
      if (state.isPlaying) startPlayback(state.playhead, null);
    });
    $("sliderFadeIn").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("valFadeIn").textContent = `${v.toFixed(1)}s`;
      updateSelectedClip({ fadeIn: v }, false);
    });
    $("sliderFadeIn").addEventListener("change", () => {
      if (state.isPlaying) startPlayback(state.playhead, null);
    });
    $("sliderFadeOut").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("valFadeOut").textContent = `${v.toFixed(1)}s`;
      updateSelectedClip({ fadeOut: v }, false);
    });
    $("sliderFadeOut").addEventListener("change", () => {
      if (state.isPlaying) startPlayback(state.playhead, null);
    });

    $("btnPreviewClip").addEventListener("click", () => {
      const info = getSelectedClipLayout();
      if (!info) return;
      // Audition strictly the user's protected [coreStart, coreEnd] lines
      const coreOffsetStart = info.clip.timelineStart + info.clip.padLeft;
      const coreOffsetEnd = coreOffsetStart + info.clip.coreLength;
      startPlayback(coreOffsetStart, coreOffsetEnd);
    });
    $("btnPreviewOutXf").addEventListener("click", () => {
      const info = getSelectedClipLayout();
      if (!info || info.index >= info.layout.transitions.length) return;
      const tr = info.layout.transitions[info.index];
      const startPreview = Math.max(0, tr.overlapStart - 3.5);
      const endPreview = Math.min(info.layout.totalDuration, tr.overlapEnd + 3.5);
      startPlayback(startPreview, endPreview);
    });
    $("btnDuplicateClip").addEventListener("click", duplicateSelectedClip);
    $("btnResetTrim").addEventListener("click", () => {
      const info = getSelectedClipLayout();
      if (!info) return;
      updateSelectedClip({ start: 0, end: info.clip.track.duration, fadeIn: 0, fadeOut: 0 }, true);
      toast("Reset clip trim");
    });
    $("btnRemoveClip").addEventListener("click", () => {
      const idx = state.clips.findIndex((c) => c.clipId === state.selectedClipId);
      if (idx !== -1) removeClip(idx);
    });

    // Transport
    $("btnPlayPause").addEventListener("click", () => {
      if (state.isPlaying) pausePlayback(true);
      else startPlayback(null, null);
    });
    $("btnStop").addEventListener("click", stopPlayback);
    $("btnPrevTrack").addEventListener("click", () => {
      const layout = computeLayout();
      const prev = [...layout.clips].reverse().find((c) => c.timelineStart < state.playhead - 0.5);
      seekTo(prev ? prev.timelineStart : 0);
    });
    $("btnNextTrack").addEventListener("click", () => {
      const layout = computeLayout();
      const next = layout.clips.find((c) => c.timelineStart > state.playhead + 0.2);
      if (next) seekTo(next.timelineStart);
    });
    $("btnLoop").addEventListener("click", () => {
      state.loop = !state.loop;
      updateTransportUI();
    });
    $("masterVolumeSlider").addEventListener("input", (e) => {
      const pct = Number(e.target.value);
      state.masterVolume = pct / 100;
      $("masterVolumeVal").textContent = `${pct}%`;
      if (state.masterGain) state.masterGain.gain.value = state.masterVolume;
    });

    // Crossfade Popover
    $("btnCloseXfPop").addEventListener("click", closeXfPopover);
    $("xfDurSlider").addEventListener("input", (e) => updateActiveXf({ duration: Number(e.target.value) }));
    document.querySelectorAll("#transitionPopover .chip").forEach((ch) => {
      ch.addEventListener("click", () => updateActiveXf({ duration: Number(ch.dataset.xf) }));
    });
    document.querySelectorAll("#curveGrid .curve-opt").forEach((opt) => {
      opt.addEventListener("click", () => updateActiveXf({ curve: opt.dataset.curve }));
    });
    $("btnPreviewThisXf").addEventListener("click", () => {
      const idx = state.activeXfIndex;
      if (idx === null) return;
      const layout = computeLayout();
      const tr = layout.transitions[idx];
      if (!tr) return;
      const s = Math.max(0, tr.overlapStart - 3.0);
      const e = Math.min(layout.totalDuration, tr.overlapEnd + 3.0);
      startPlayback(s, e);
    });
    document.addEventListener("click", (e) => {
      const pop = $("transitionPopover");
      if (!pop.hidden && !pop.contains(e.target) && !e.target.closest(".xf-badge") && !e.target.closest(".seq-xf-btn")) {
        closeXfPopover();
      }
    });

    // Export Modal
    $("btnExport").addEventListener("click", openExportModal);
    $("btnCloseExport").addEventListener("click", () => ($("exportModal").hidden = true));
    $("btnCancelExport").addEventListener("click", () => ($("exportModal").hidden = true));
    $("exportFormat").addEventListener("change", (e) => {
      $("bitrateField").hidden = e.target.value === "wav";
    });
    $("btnStartExport").addEventListener("click", runExport);

    // Projects Modal
    $("btnProjects").addEventListener("click", openProjectsModal);
    $("btnCloseProjects").addEventListener("click", () => ($("projectsModal").hidden = true));
    $("btnNewProject").addEventListener("click", createNewProject);
    $("btnRenameActiveProject").addEventListener("click", () => {
      if (state.activeProjectId) renameProject(state.activeProjectId);
    });
    $("saveAsProjectForm").addEventListener("submit", (e) => {
      e.preventDefault();
      saveAsNewProject($("saveAsProjectInput").value);
    });

    // Library Modal
    $("btnLibrary").addEventListener("click", openLibraryModal);
    $("btnCloseLibrary").addEventListener("click", () => ($("libraryModal").hidden = true));
    [$("exportModal"), $("libraryModal"), $("projectsModal")].forEach((m) => {
      m.addEventListener("click", (e) => {
        if (e.target === m) m.hidden = true;
      });
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (["input", "textarea", "select"].includes(tag)) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (state.clips.length) {
          if (state.isPlaying) pausePlayback(true);
          else startPlayback(null, null);
        }
      } else if (e.key === "Escape") {
        closeXfPopover();
        $("exportModal").hidden = true;
        $("libraryModal").hidden = true;
        $("projectsModal").hidden = true;
      } else if (e.key === "ArrowLeft" && state.clips.length) {
        seekTo(state.playhead - 2);
      } else if (e.key === "ArrowRight" && state.clips.length) {
        seekTo(state.playhead + 2);
      }
    });

    // Responsive redraw
    window.addEventListener("resize", () => {
      if (state.clips.length) {
        renderTimeline();
        updatePlayheadVisual();
      }
    });
  }

  function handleTrimPointerMove(e) {
    const info = getSelectedClipLayout();
    if (!info || !state.trimDrag) return;
    const { clip } = info;
    const { mode, rect } = state.trimDrag;
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const sec = (x / rect.width) * clip.track.duration;
    const tip = $("trimTooltip");

    if (mode === "start") {
      const newStart = clamp(sec, 0, clip.coreEnd - 0.1);
      updateSelectedClip({ start: newStart }, false);
      tip.textContent = `In ${fmtTime(newStart)}`;
      tip.style.left = `${clamp(x, 38, rect.width - 38)}px`;
      tip.hidden = false;
    } else if (mode === "end") {
      const newEnd = clamp(sec, clip.coreStart + 0.1, clip.track.duration);
      updateSelectedClip({ end: newEnd }, false);
      tip.textContent = `Out ${fmtTime(newEnd)}`;
      tip.style.left = `${clamp(x, 38, rect.width - 38)}px`;
      tip.hidden = false;
    } else {
      const clampedInClip = clamp(sec, clip.start, clip.end);
      const timelinePos = clip.timelineStart + (clampedInClip - clip.start);
      seekTo(timelinePos);
      tip.textContent = fmtTime(clampedInClip);
      tip.style.left = `${clamp(x, 34, rect.width - 34)}px`;
      tip.hidden = false;
    }
  }

  // ---------- Init ----------
  async function init() {
    bindEvents();
    await Promise.all([loadSystemStatus(), loadTracksLibrary()]);
    restoreProject();
    // Seed existing ready jobs so they aren't re-added on page refresh
    try {
      const res = await fetch(apiUrl("/api/jobs"));
      if (res.ok) {
        const data = await res.json();
        state.jobs = data.jobs || [];
        for (const j of state.jobs) {
          if (j.status === "ready") state.seenJobTracks.add(j.id);
        }
        renderJobs();
        if (state.jobs.some((j) => !["ready", "error"].includes(j.status))) {
          schedulePoll();
        }
      }
    } catch (_) {}
    renderAll();
  }

  init();
})();
