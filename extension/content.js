/**
 * Dynamic Subtitles — ISOLATED-world video detector & zero-overhead subtitle overlay engine.
 */
(() => {
  if (window.__DYNAMIC_SUBTITLES_CONTENT__) return;
  window.__DYNAMIC_SUBTITLES_CONTENT__ = true;

  const INTERCEPT_TAG = "DYNAMIC_SUBTITLES_INTERCEPT";
  const CONTENT_TAG = "DYNAMIC_SUBTITLES_CONTENT";

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const videoMap = new Map(); // videoId -> HTMLVideoElement
  let nextVideoSeq = 0;

  const capturedTracks = new Map(); // trackId -> { id, label, lang, format, url, hasContent, content, sourceType, size, capturedAt, preview }
  let manifestMeta = null;
  let stickyDomMeta = { title: "", episodeInfo: "" };
  let currentPlaybackSignature = "";
  let lastUrl = window.location.href;

  function extractTrackPreview(content, format) {
    if (!content) return "";
    try {
      const s = String(content).slice(0, 6000);
      if (format === "ttml" || s.trimStart().startsWith("<")) {
        const m = s.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
        if (m) {
          const clean = m[1].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          return clean.slice(0, 56);
        }
      } else if (format === "json3" || s.trimStart().startsWith("{")) {
        const data = JSON.parse(content);
        for (const ev of data.events || []) {
          if (!ev.segs) continue;
          const txt = ev.segs.map((x) => x.utf8 || "").join("").replace(/\s+/g, " ").trim();
          if (txt) return txt.slice(0, 56);
        }
      } else {
        const lines = s.replace(/\r/g, "").split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes("-->")) {
            const textLines = [];
            for (let j = i + 1; j < lines.length && lines[j].trim(); j++) {
              textLines.push(lines[j].replace(/<[^>]+>/g, "").trim());
            }
            const joined = textLines.join(" ").trim();
            if (joined) return joined.slice(0, 56);
          }
        }
      }
    } catch (_) {}
    return "";
  }

  const pendingFetches = new Map(); // requestId -> { resolve, reject }
  let fetchSeq = 0;

  const DEFAULT_SETTINGS = {
    fontSizePct: 100,       // % relative to responsive video height
    bottomPct: 8,           // % from bottom of video
    bgOpacity: 72,          // 0..100
    offsetMs: 0,            // timing adjustment in ms
    dualSubtitles: false,   // show original below translated
    hideNativeCaptions: true,
    enabled: true,
  };

  let settings = { ...DEFAULT_SETTINGS };
  chrome.storage.local.get(["dsSettings"], (res) => {
    if (res && res.dsSettings) {
      settings = { ...DEFAULT_SETTINGS, ...res.dsSettings };
      renderer.applySettings();
    }
  });

  // ---------------------------------------------------------------------------
  // Video Discovery (handles Shadow DOM + SPA navigation)
  // ---------------------------------------------------------------------------
  function collectVideosInRoot(root, out) {
    if (!root) return;
    try {
      const vids = root.querySelectorAll("video");
      for (const v of vids) out.push(v);
      const all = root.querySelectorAll("*");
      for (const el of all) {
        if (el.shadowRoot) {
          collectVideosInRoot(el.shadowRoot, out);
        }
      }
    } catch (_) {}
  }

  function getOrAssignVideoId(video) {
    if (!video.__dsVideoId) {
      video.__dsVideoId = `vid-${++nextVideoSeq}`;
    }
    videoMap.set(video.__dsVideoId, video);
    return video.__dsVideoId;
  }

  function scanVideos() {
    const found = [];
    collectVideosInRoot(document, found);

    // Prune detached videos
    for (const [id, v] of videoMap.entries()) {
      if (!v.isConnected) videoMap.delete(id);
    }

    const descriptors = found.map((v, index) => {
      const id = getOrAssignVideoId(v);
      const rect = v.getBoundingClientRect();
      const area = Math.round(rect.width * rect.height);
      return {
        id,
        index,
        width: v.videoWidth || Math.round(rect.width),
        height: v.videoHeight || Math.round(rect.height),
        displayWidth: Math.round(rect.width),
        displayHeight: Math.round(rect.height),
        area,
        duration: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
        currentTime: Number.isFinite(v.currentTime) ? Math.round(v.currentTime) : 0,
        paused: v.paused,
        readyState: v.readyState,
        isActiveOverlay: renderer.video === v && renderer.cues.length > 0,
      };
    });

    // Sort largest visible video first
    descriptors.sort((a, b) => {
      if (b.area !== a.area) return b.area - a.area;
      return b.duration - a.duration;
    });
    return descriptors;
  }

  function scanNativeTextTracks() {
    const found = [];
    collectVideosInRoot(document, found);
    for (const v of found) {
      // <track> DOM elements
      const trackEls = v.querySelectorAll("track");
      for (const tr of trackEls) {
        const src = tr.src;
        if (!src) continue;
        const id = `native-el:${src}`;
        if (!capturedTracks.has(id)) {
          capturedTracks.set(id, {
            id,
            label: tr.label || tr.srclang || "HTML5 Track",
            lang: tr.srclang || "",
            format: src.toLowerCase().endsWith(".srt") ? "srt" : "vtt",
            url: src,
            hasContent: false,
            content: null,
            sourceType: "html5-track",
            size: 0,
          });
        }
      }

      // Live TextTrack API cues already loaded in memory
      if (v.textTracks) {
        for (let i = 0; i < v.textTracks.length; i++) {
          const tt = v.textTracks[i];
          if (tt.kind !== "subtitles" && tt.kind !== "captions") continue;
          if (!tt.cues || tt.cues.length === 0) continue;
          const id = `texttrack:${tt.language || i}:${tt.label || i}`;
          const lines = ["WEBVTT\n"];
          for (let j = 0; j < tt.cues.length; j++) {
            const c = tt.cues[j];
            if (typeof c.text !== "string") continue;
            lines.push(`${j + 1}\n${fmtVttTime(c.startTime)} --> ${fmtVttTime(c.endTime)}\n${c.text}\n`);
          }
          const vttText = lines.join("\n");
          capturedTracks.set(id, {
            id,
            label: `${tt.label || tt.language || "Browser Track"} (Loaded)`,
            lang: tt.language || "",
            format: "vtt",
            url: "",
            hasContent: true,
            content: vttText,
            sourceType: "texttrack",
            size: vttText.length,
          });
        }
      }
    }
  }

  function fmtVttTime(sec) {
    const msTotal = Math.max(0, Math.round(sec * 1000));
    const h = String(Math.floor(msTotal / 3600000)).padStart(2, "0");
    const m = String(Math.floor((msTotal % 3600000) / 60000)).padStart(2, "0");
    const s = String(Math.floor((msTotal % 60000) / 1000)).padStart(2, "0");
    const ms = String(msTotal % 1000).padStart(3, "0");
    return `${h}:${m}:${s}.${ms}`;
  }

  // ---------------------------------------------------------------------------
  // Media Metadata Extraction (Prime Video, YouTube, Netflix, generic)
  // ---------------------------------------------------------------------------
  function normalizeEpisodeLabel(raw) {
    const s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    // Normalize formats like "S1 E1 Years", "Season 1, Ep. 1 - Years", "S01:E01 Years"
    const m = s.match(/^(?:S|Season\s*)(\d{1,2})\s*[,:.\-\s]*\s*(?:E|Ep\.?|Episode)\s*(\d{1,3})(?:\s*[:.\-\s]\s*(.+))?$/i);
    if (m) {
      const sStr = String(parseInt(m[1], 10)).padStart(2, "0");
      const eStr = String(parseInt(m[2], 10)).padStart(2, "0");
      const rest = (m[3] || "").trim();
      return rest ? `S${sStr}E${eStr} - ${rest}` : `S${sStr}E${eStr}`;
    }
    return s;
  }

  function queryDeepText(selectors) {
    const searchRoot = (root) => {
      for (const sel of selectors) {
        try {
          const el = root.querySelector(sel);
          const txt = el && el.textContent ? el.textContent.replace(/\s+/g, " ").trim() : "";
          if (txt) return txt;
        } catch (_) {}
      }
      return "";
    };
    const topHit = searchRoot(document);
    if (topHit) return topHit;
    try {
      for (const el of document.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const hit = searchRoot(el.shadowRoot);
          if (hit) return hit;
        }
      }
    } catch (_) {}
    return "";
  }

  function captureDomMetadata() {
    const host = window.location.hostname.toLowerCase();
    if (host.includes("amazon.") || host.includes("primevideo.")) {
      const domTitle = queryDeepText([
        ".atvwebplayersdk-title-text",
        '[class*="atvwebplayersdk-title"]',
        '[data-testid="player-title"]',
        ".webPlayerUIContainer h1",
        '[data-automation-id="title"]',
      ]);
      const domSub = queryDeepText([
        ".atvwebplayersdk-subtitle-text",
        '[class*="atvwebplayersdk-subtitle"]',
        '[data-testid="player-subtitle"]',
        ".atvwebplayersdk-infobar-container h2",
        ".webPlayerUIContainer h2",
      ]);
      if (domTitle) stickyDomMeta.title = domTitle;
      if (domSub && domSub !== domTitle) stickyDomMeta.episodeInfo = normalizeEpisodeLabel(domSub);
    } else if (host.includes("netflix.com")) {
      const titleContainer = document.querySelector('[data-uia="video-title"]');
      if (titleContainer) {
        const h4 = titleContainer.querySelector("h4")?.textContent?.trim() || "";
        const spans = Array.from(titleContainer.querySelectorAll("span"))
          .map((s) => s.textContent.trim())
          .filter(Boolean);
        if (h4) stickyDomMeta.title = h4;
        if (spans.length > 0) stickyDomMeta.episodeInfo = normalizeEpisodeLabel(spans.join(" "));
      }
    }
  }

  // Passively capture Prime Video / Netflix player HUD title & episode while HUD is briefly visible
  let domMetaTimer = null;
  function scheduleDomMetaCapture() {
    if (domMetaTimer) return;
    domMetaTimer = setTimeout(() => {
      domMetaTimer = null;
      captureDomMetadata();
    }, 350);
  }
  const _metaHost = window.location.hostname.toLowerCase();
  if (_metaHost.includes("amazon.") || _metaHost.includes("primevideo.") || _metaHost.includes("netflix.com")) {
    const startMetaObserver = () => {
      captureDomMetadata();
      if (!document.body) return;
      const obs = new MutationObserver(scheduleDomMetaCapture);
      obs.observe(document.body, { childList: true, subtree: true });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startMetaObserver, { once: true });
    } else {
      startMetaObserver();
    }
  }

  function extractMediaMetadata() {
    captureDomMetadata();
    const host = window.location.hostname.toLowerCase();
    const url = window.location.href;
    let platform = "web";
    let title = document.title || "Untitled Video";
    let episodeInfo = "";
    let mediaId = "";

    if (host.includes("amazon.") || host.includes("primevideo.")) {
      platform = "primevideo";
      if (stickyDomMeta.title) title = stickyDomMeta.title;
      if (stickyDomMeta.episodeInfo) episodeInfo = stickyDomMeta.episodeInfo;

      const asinM = url.match(/\/(?:detail|dp)\/([A-Z0-9]{10,})/i) || url.match(/[?&]gti=([^&]+)/i);
      if (asinM) mediaId = asinM[1];
    } else if (host.includes("youtube.com") || host.includes("youtu.be")) {
      platform = "youtube";
      const ytTitle =
        document.querySelector("h1.ytd-watch-metadata yt-formatted-string")?.textContent?.trim() ||
        document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim();
      if (ytTitle) title = ytTitle;
      const vidM = url.match(/[?&]v=([a-zA-Z0-9_-]{6,})/);
      if (vidM) mediaId = vidM[1];
    } else if (host.includes("netflix.com")) {
      platform = "netflix";
      if (stickyDomMeta.title) title = stickyDomMeta.title;
      if (stickyDomMeta.episodeInfo) episodeInfo = stickyDomMeta.episodeInfo;
      const nfM = url.match(/\/watch\/(\d+)/);
      if (nfM) mediaId = nfM[1];
    }

    // Prefer richer manifest metadata (e.g. Prime Video GetPlaybackResources) when available
    if (manifestMeta) {
      if (manifestMeta.title) title = manifestMeta.title;
      if (manifestMeta.episodeInfo) episodeInfo = normalizeEpisodeLabel(manifestMeta.episodeInfo);
      if (manifestMeta.mediaId) mediaId = manifestMeta.mediaId;
      if (manifestMeta.platform) platform = manifestMeta.platform;
    }

    // Clean common streaming title suffixes
    title = title
      .replace(/^Watch\s+/i, "")
      .replace(/\s*\|\s*Prime Video.*$/i, "")
      .replace(/\s*-\s*Amazon.*$/i, "")
      .trim();

    // Prevent episodes sharing the same Prime Video /detail/<SHOW_ASIN> URL from colliding
    if (platform === "primevideo" && mediaId && episodeInfo && (!manifestMeta || !manifestMeta.mediaId)) {
      const epSlug = episodeInfo.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
      if (epSlug) mediaId = `${mediaId}::${epSlug}`;
    }

    return {
      platform,
      title: title || "Untitled Video",
      episode_info: episodeInfo,
      media_id: mediaId,
      page_url: url,
    };
  }

  // ---------------------------------------------------------------------------
  // Listen to MAIN-world interceptor messages
  // ---------------------------------------------------------------------------
  function normalizeTrackKey(url, lang, format) {
    if (url) {
      try {
        const u = new URL(url);
        return `${u.origin}${u.pathname}`;
      } catch (_) {
        return url.slice(0, 180);
      }
    }
    return `inline:${lang}:${format}`;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== INTERCEPT_TAG) return;
    const msg = event.data;

    // Reset captured tracks if SPA navigated to a different video URL
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      capturedTracks.clear();
      manifestMeta = null;
      stickyDomMeta = { title: "", episodeInfo: "" };
      currentPlaybackSignature = "";
      renderer.clear();
    }

    if (msg.type === "SUBTITLE_CAPTURED") {
      captureDomMetadata();
      const key = normalizeTrackKey(msg.url, msg.lang, msg.format);
      const existing = capturedTracks.get(key);
      const label =
        (existing && existing.label) ||
        (msg.lang ? `${msg.lang.toUpperCase()} (${msg.format.toUpperCase()})` : `Captured (${msg.format.toUpperCase()})`);
      capturedTracks.set(key, {
        id: key,
        label,
        lang: msg.lang || (existing && existing.lang) || "",
        format: msg.format || "vtt",
        url: msg.url || "",
        hasContent: true,
        content: msg.content,
        sourceType: (existing && existing.sourceType) || "captured",
        size: msg.content ? msg.content.length : 0,
        capturedAt: Date.now(),
        preview: extractTrackPreview(msg.content, msg.format),
      });
    } else if (msg.type === "MANIFEST_TRACKS") {
      captureDomMetadata();
      const newMediaId = msg.mediaMeta?.mediaId || "";
      const newTrackKeys = new Set(
        Array.isArray(msg.tracks) ? msg.tracks.map((t) => normalizeTrackKey(t.url, t.lang, t.format)) : []
      );
      const trackSig = Array.from(newTrackKeys).sort().join("|");
      const nextSig = newMediaId || trackSig;

      // Whenever Prime Video / YouTube starts a new playback session (e.g. Episode 1 -> Episode 2 on same /detail/ URL),
      // ALWAYS prune tracks that do not belong to the new playback session and reset previous episode state!
      if (msg.isNewPlayback && nextSig && nextSig !== currentPlaybackSignature) {
        for (const existingKey of Array.from(capturedTracks.keys())) {
          if (!newTrackKeys.has(existingKey)) {
            capturedTracks.delete(existingKey);
          }
        }
        if (currentPlaybackSignature) {
          stickyDomMeta = { title: "", episodeInfo: "" };
          manifestMeta = null;
          renderer.clear();
          renderer.setStatus("");
        }
        currentPlaybackSignature = nextSig;
      }

      if (msg.mediaMeta) {
        const merged = { ...(manifestMeta || {}) };
        for (const [k, v] of Object.entries(msg.mediaMeta)) {
          if (v) merged[k] = v;
        }
        manifestMeta = merged;
      }
      if (Array.isArray(msg.tracks)) {
        const now = Date.now();
        for (const t of msg.tracks) {
          const key = normalizeTrackKey(t.url, t.lang, t.format);
          const existing = capturedTracks.get(key);
          capturedTracks.set(key, {
            id: key,
            label: t.label || (existing && existing.label) || t.lang || "Subtitles",
            lang: t.lang || (existing && existing.lang) || "",
            format: t.format || (existing && existing.format) || "ttml",
            url: t.url || (existing && existing.url) || "",
            hasContent: Boolean(existing && existing.hasContent),
            content: (existing && existing.content) || null,
            sourceType: t.sourceType || "manifest",
            size: (existing && existing.size) || 0,
            capturedAt: now,
            preview: (existing && existing.preview) || "",
          });
        }
      }
    } else if (
      msg.type === "FETCH_TRACK_RESULT" ||
      msg.type === "PRIME_SEASON_RESULT" ||
      msg.type === "PRIME_EPISODE_SUBTITLE_RESULT"
    ) {
      const pending = pendingFetches.get(msg.requestId);
      if (pending) {
        pendingFetches.delete(msg.requestId);
        if (msg.ok) pending.resolve(msg);
        else pending.reject(new Error(msg.error || "Request failed"));
      }
    }
  });

  function callMainWorld(type, payload = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const requestId = `req-${++fetchSeq}`;
      const timer = setTimeout(() => {
        pendingFetches.delete(requestId);
        reject(new Error(`Timed out waiting for ${type}`));
      }, timeoutMs);
      pendingFetches.set(requestId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      window.postMessage({ source: CONTENT_TAG, type, requestId, ...payload }, "*");
    });
  }

  function fetchTrackInMainWorld(url) {
    return callMainWorld("FETCH_TRACK_URL", { url }, 20000).then((res) => ({
      content: res.content,
      format: res.format,
    }));
  }

  async function resolveTrackContent(trackId) {
    scanNativeTextTracks();
    const track = capturedTracks.get(trackId);
    if (!track) throw new Error("Selected subtitle track is no longer available");
    if (track.hasContent && track.content) {
      return { content: track.content, format: track.format, track };
    }
    if (!track.url) {
      throw new Error("Track has no downloadable URL");
    }
    const fetched = await fetchTrackInMainWorld(track.url);
    track.content = fetched.content;
    track.format = fetched.format || track.format;
    track.hasContent = true;
    track.size = fetched.content.length;
    return { content: track.content, format: track.format, track };
  }

  // ---------------------------------------------------------------------------
  // Zero-Overhead, Millisecond-Accurate Subtitle Overlay Renderer
  // ---------------------------------------------------------------------------
  class SubtitleOverlayRenderer {
    constructor() {
      this.video = null;
      this.cues = []; // sorted [{id, start, end, text, orig, translated}]
      this.activeLabel = "";
      this.activeLang = "";
      this.activeEntryId = null;

      this.hostEl = null;
      this.shadow = null;
      this.boxEl = null;
      this.statusEl = null;
      this.statusHideTimer = null;
      this.styleEl = null;
      this.nativeHideStyleEl = null;

      this.timerId = null;
      this.lastRenderedKey = "";
      this.resizeObserver = null;

      this._onVideoEvent = this._onVideoEvent.bind(this);
      this._onTimeUpdate = this._onTimeUpdate.bind(this);
      this._onFullscreenChange = this._onFullscreenChange.bind(this);
      this._syncGeometry = this._syncGeometry.bind(this);

      document.addEventListener("fullscreenchange", this._onFullscreenChange);
      document.addEventListener("webkitfullscreenchange", this._onFullscreenChange);
    }

    attach(video, cues, meta = {}) {
      if (!video) return;

      if (this.video !== video) {
        this._detachVideoListeners();
        this.video = video;
        this._attachVideoListeners();
      }

      this.cues = (cues || []).slice().sort((a, b) => a.start - b.start || a.end - b.end);
      if (meta.label !== undefined) this.activeLabel = meta.label;
      if (meta.lang !== undefined) this.activeLang = meta.lang;
      if (meta.entryId !== undefined) this.activeEntryId = meta.entryId;

      this._ensureOverlayMounted();
      this.applySettings();
      this.lastRenderedKey = "";
      this._renderAndSchedule();
    }

    updateCues(cues, meta = {}) {
      if (!this.video) {
        const vids = scanVideos();
        if (vids.length > 0) this.attach(videoMap.get(vids[0].id), cues, meta);
        return;
      }
      this.cues = (cues || []).slice().sort((a, b) => a.start - b.start || a.end - b.end);
      if (meta.label !== undefined) this.activeLabel = meta.label;
      if (meta.lang !== undefined) this.activeLang = meta.lang;
      if (meta.entryId !== undefined) this.activeEntryId = meta.entryId;
      this.lastRenderedKey = "";
      this._renderAndSchedule();
    }

    clear() {
      this._clearTimer();
      this.cues = [];
      this.activeLabel = "";
      this.activeLang = "";
      this.activeEntryId = null;
      this.lastRenderedKey = "";
      if (this.boxEl) this.boxEl.innerHTML = "";
      this._setNativeCaptionsHidden(false);
    }

    _attachVideoListeners() {
      if (!this.video) return;
      for (const evt of ["play", "pause", "seeked", "ratechange", "loadedmetadata"]) {
        this.video.addEventListener(evt, this._onVideoEvent);
      }
      this.video.addEventListener("timeupdate", this._onTimeUpdate);

      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(this._syncGeometry);
        this.resizeObserver.observe(this.video);
      }
    }

    _detachVideoListeners() {
      this._clearTimer();
      if (this.video) {
        for (const evt of ["play", "pause", "seeked", "ratechange", "loadedmetadata"]) {
          this.video.removeEventListener(evt, this._onVideoEvent);
        }
        this.video.removeEventListener("timeupdate", this._onTimeUpdate);
      }
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
    }

    _findMountParent() {
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      if (fsEl && this.video && (fsEl === this.video || fsEl.contains(this.video))) {
        return fsEl === this.video ? document.body : fsEl;
      }
      if (!this.video) return document.body;

      // Walk up to find a positioned player container that wraps the video
      let cur = this.video.parentElement;
      let best = cur || document.body;
      for (let depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
        const st = window.getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 120 && st.position !== "static") {
          best = cur;
          break;
        }
        cur = cur.parentElement;
      }
      return best || document.body;
    }

    _ensureOverlayMounted() {
      if (!this.hostEl) {
        this.hostEl = document.createElement("div");
        this.hostEl.setAttribute("data-dynamic-subtitles-overlay", "1");
        this.hostEl.style.cssText =
          "position:absolute;pointer-events:none;z-index:2147483647;overflow:hidden;box-sizing:border-box;";
        this.shadow = this.hostEl.attachShadow({ mode: "open" });

        this.styleEl = document.createElement("style");
        this.statusEl = document.createElement("div");
        this.statusEl.className = "ds-status ds-status-hidden";
        this.boxEl = document.createElement("div");
        this.boxEl.className = "ds-container";
        this.shadow.appendChild(this.styleEl);
        this.shadow.appendChild(this.statusEl);
        this.shadow.appendChild(this.boxEl);
      }

      const mountParent = this._findMountParent();
      if (mountParent && this.hostEl.parentElement !== mountParent) {
        const parentStyle = window.getComputedStyle(mountParent);
        if (parentStyle.position === "static" && mountParent !== document.body) {
          mountParent.style.position = "relative";
        }
        mountParent.appendChild(this.hostEl);
      }
      this._syncGeometry();
    }

    _syncGeometry() {
      if (!this.hostEl || !this.video) return;
      const parent = this.hostEl.parentElement;
      if (!parent) return;

      const vRect = this.video.getBoundingClientRect();
      const pRect = parent.getBoundingClientRect();
      if (vRect.width < 10 || vRect.height < 10) return;

      const top = vRect.top - pRect.top + parent.scrollTop;
      const left = vRect.left - pRect.left + parent.scrollLeft;

      this.hostEl.style.top = `${Math.round(top)}px`;
      this.hostEl.style.left = `${Math.round(left)}px`;
      this.hostEl.style.width = `${Math.round(vRect.width)}px`;
      this.hostEl.style.height = `${Math.round(vRect.height)}px`;

      this._updateShadowCss(vRect.height);
    }

    _updateShadowCss(videoHeight) {
      if (!this.styleEl) return;
      const h = Math.max(240, videoHeight || 540);
      const basePx = Math.max(15, Math.min(54, Math.round(h * 0.046 * (settings.fontSizePct / 100))));
      const origPx = Math.max(12, Math.round(basePx * 0.72));
      const bgAlpha = Math.max(0, Math.min(1, settings.bgOpacity / 100)).toFixed(2);
      const bottomPct = Math.max(1, Math.min(45, settings.bottomPct));

      this.styleEl.textContent = `
        .ds-container {
          position: absolute;
          left: 4%;
          right: 4%;
          bottom: ${bottomPct}%;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: flex-end;
          gap: 6px;
          text-align: center;
          pointer-events: none;
          user-select: none;
          -webkit-font-smoothing: antialiased;
        }
        .ds-cue {
          display: inline-block;
          max-width: 92%;
          padding: 0.16em 0.52em;
          border-radius: 6px;
          background: rgba(8, 10, 14, ${bgAlpha});
          color: #ffffff;
          font-family: "Segoe UI", system-ui, -apple-system, "Noto Sans", Roboto, Arial, sans-serif;
          font-size: ${basePx}px;
          font-weight: 600;
          line-height: 1.32;
          letter-spacing: 0.01em;
          text-shadow: 0 2px 4px rgba(0, 0, 0, 0.9), 0 0 2px rgba(0, 0, 0, 0.95);
          white-space: pre-wrap;
        }
        .ds-orig {
          display: block;
          margin-top: 4px;
          font-size: ${origPx}px;
          font-weight: 500;
          color: rgba(226, 232, 240, 0.88);
        }
        .ds-status {
          position: absolute;
          top: 14px;
          right: 16px;
          max-width: 70%;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 6px 11px;
          border-radius: 999px;
          background: rgba(15, 17, 23, 0.84);
          border: 1px solid rgba(99, 102, 241, 0.55);
          color: #eef1f7;
          font-family: "Segoe UI", system-ui, -apple-system, Roboto, sans-serif;
          font-size: 12px;
          font-weight: 600;
          letter-spacing: 0.01em;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
          transition: opacity 0.25s ease;
          pointer-events: none;
          user-select: none;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .ds-status-hidden {
          display: none;
        }
        .ds-status-ok {
          border-color: rgba(16, 185, 129, 0.65);
        }
        .ds-status-err {
          border-color: rgba(239, 68, 68, 0.65);
        }
        .ds-status-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #818cf8;
          animation: ds-pulse 1.2s ease-in-out infinite;
        }
        .ds-status-ok .ds-status-dot {
          background: #10b981;
          animation: none;
        }
        .ds-status-err .ds-status-dot {
          background: #ef4444;
          animation: none;
        }
        @keyframes ds-pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(0.8); }
        }
      `;
    }

    setStatus(text, kind = "working", autoHideMs = 0, videoId = null) {
      if (this.statusHideTimer) {
        clearTimeout(this.statusHideTimer);
        this.statusHideTimer = null;
      }
      if (!text) {
        if (this.statusEl) this.statusEl.className = "ds-status ds-status-hidden";
        return;
      }
      if (!this.video) {
        const videos = scanVideos();
        const target =
          (videoId && videoMap.get(videoId)) ||
          (videos.length > 0 ? videoMap.get(videos[0].id) : null);
        if (!target) return;
        this.video = target;
        this._attachVideoListeners();
      }
      this._ensureOverlayMounted();
      if (!this.statusEl) return;
      const cls =
        kind === "ok"
          ? "ds-status ds-status-ok"
          : kind === "err"
          ? "ds-status ds-status-err"
          : "ds-status";
      this.statusEl.className = cls;
      this.statusEl.innerHTML = `<span class="ds-status-dot"></span><span>${this._sanitizeHtml(text)}</span>`;
      if (autoHideMs > 0) {
        this.statusHideTimer = setTimeout(() => {
          this.statusHideTimer = null;
          if (this.statusEl) this.statusEl.className = "ds-status ds-status-hidden";
        }, autoHideMs);
      }
    }

    _setNativeCaptionsHidden(hide) {
      const shouldHide = Boolean(hide && settings.enabled && this.cues.length > 0);
      if (shouldHide) {
        if (!this.nativeHideStyleEl) {
          this.nativeHideStyleEl = document.createElement("style");
          this.nativeHideStyleEl.setAttribute("data-dynamic-subtitles-hide-native", "1");
          this.nativeHideStyleEl.textContent = `
            .atvwebplayersdk-captions-overlay,
            .atvwebplayersdk-captions-text,
            .player-timedtext,
            .ytp-caption-window-container,
            .shaka-text-container {
              opacity: 0 !important;
              visibility: hidden !important;
            }
            video::cue {
              opacity: 0 !important;
              color: transparent !important;
              background: transparent !important;
            }
          `;
          (document.head || document.documentElement).appendChild(this.nativeHideStyleEl);
        }
      } else if (this.nativeHideStyleEl) {
        this.nativeHideStyleEl.remove();
        this.nativeHideStyleEl = null;
      }
    }

    applySettings() {
      if (this.video) {
        const r = this.video.getBoundingClientRect();
        this._updateShadowCss(r.height);
      }
      this._setNativeCaptionsHidden(settings.hideNativeCaptions);
      if (this.boxEl) {
        this.boxEl.style.display = settings.enabled ? "flex" : "none";
      }
      this.lastRenderedKey = "";
      this._renderAndSchedule();
    }

    _onFullscreenChange() {
      setTimeout(() => {
        this._ensureOverlayMounted();
        this._syncGeometry();
      }, 60);
    }

    _onVideoEvent() {
      this._renderAndSchedule();
    }

    _onTimeUpdate() {
      // Lightweight drift guard: only re-sync if timer isn't running or active cues changed
      if (!this.video || !settings.enabled || this.cues.length === 0) return;
      const t = this.video.currentTime - settings.offsetMs / 1000;
      const active = this._findActiveCues(t);
      const key = active.map((c) => `${c.id}:${c.text}`).join("|");
      if (key !== this.lastRenderedKey) {
        this._renderActive(active, key);
        this._scheduleNextBoundary(t, active);
      }
    }

    _clearTimer() {
      if (this.timerId !== null) {
        clearTimeout(this.timerId);
        this.timerId = null;
      }
    }

    /** Binary search for all cues active at time `t` (O(log N)). */
    _findActiveCues(t) {
      const cues = this.cues;
      const n = cues.length;
      if (n === 0) return [];

      // Find last cue with start <= t
      let lo = 0;
      let hi = n - 1;
      let pos = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (cues[mid].start <= t) {
          pos = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      if (pos === -1) return [];

      // Scan backward slightly for overlapping cues (rarely more than 3-4)
      const active = [];
      const minScan = Math.max(0, pos - 12);
      for (let i = minScan; i <= pos; i++) {
        if (cues[i].start <= t && t < cues[i].end) {
          active.push(cues[i]);
        }
      }
      return active;
    }

    _findNextStartTime(t) {
      const cues = this.cues;
      let lo = 0;
      let hi = cues.length - 1;
      let ans = Infinity;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (cues[mid].start > t) {
          ans = cues[mid].start;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      return ans;
    }

    _sanitizeHtml(raw) {
      const escaped = String(raw || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      // Re-enable safe italic/bold/underline formatting tags
      return escaped
        .replace(/&lt;(\/?(?:i|b|u))&gt;/gi, "<$1>")
        .replace(/\n/g, "<br>");
    }

    _renderActive(active, key) {
      this.lastRenderedKey = key;
      if (!this.boxEl) return;
      if (!settings.enabled || active.length === 0) {
        this.boxEl.innerHTML = "";
        return;
      }

      const htmlParts = active.map((c) => {
        const mainHtml = this._sanitizeHtml(c.text);
        const showOrig = settings.dualSubtitles && c.orig && c.orig !== c.text;
        const origHtml = showOrig ? `<span class="ds-orig">${this._sanitizeHtml(c.orig)}</span>` : "";
        return `<div class="ds-cue">${mainHtml}${origHtml}</div>`;
      });
      this.boxEl.innerHTML = htmlParts.join("");
    }

    _scheduleNextBoundary(t, active) {
      this._clearTimer();
      if (!this.video || this.video.paused || !settings.enabled || this.cues.length === 0) return;

      let nextBoundary = this._findNextStartTime(t);
      for (const c of active) {
        if (c.end > t && c.end < nextBoundary) {
          nextBoundary = c.end;
        }
      }
      if (!Number.isFinite(nextBoundary)) return;

      const rate = this.video.playbackRate || 1;
      const delayMs = Math.max(8, Math.min(30000, ((nextBoundary - t) / rate) * 1000 + 2));
      this.timerId = setTimeout(() => {
        this.timerId = null;
        this._renderAndSchedule();
      }, delayMs);
    }

    _renderAndSchedule() {
      if (!this.video || this.cues.length === 0) {
        this._clearTimer();
        if (this.boxEl) this.boxEl.innerHTML = "";
        return;
      }
      const t = this.video.currentTime - settings.offsetMs / 1000;
      const active = this._findActiveCues(t);
      const key = active.map((c) => `${c.id}:${c.text}`).join("|");
      if (key !== this.lastRenderedKey) {
        this._renderActive(active, key);
      }
      this._scheduleNextBoundary(t, active);
    }
  }

  const renderer = new SubtitleOverlayRenderer();

  // ---------------------------------------------------------------------------
  // Message Bridge with Popup & Background Service Worker
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === "GET_PAGE_STATE") {
      scanNativeTextTracks();
      const videos = scanVideos();
      const tracks = Array.from(capturedTracks.values())
        .sort((a, b) => (b.capturedAt || 0) - (a.capturedAt || 0))
        .map((t) => ({
          id: t.id,
          label: t.label,
          lang: t.lang,
          format: t.format,
          hasContent: t.hasContent,
          sourceType: t.sourceType,
          size: t.size,
          capturedAt: t.capturedAt || 0,
          preview: t.preview || "",
        }));
      // Let frames that actually own a video/tracks win over empty child iframes
      if (window !== window.top && videos.length === 0 && tracks.length === 0) {
        return false;
      }
      sendResponse({
        ok: true,
        isTopFrame: window === window.top,
        videos,
        tracks,
        meta: extractMediaMetadata(),
        activeOverlay: {
          active: renderer.cues.length > 0,
          cueCount: renderer.cues.length,
          label: renderer.activeLabel,
          lang: renderer.activeLang,
          entryId: renderer.activeEntryId,
          videoId: renderer.video ? renderer.video.__dsVideoId : null,
        },
        settings,
      });
      return false;
    }

    if (msg.type === "FETCH_TRACK_CONTENT") {
      scanNativeTextTracks();
      if (!capturedTracks.has(msg.trackId) && window !== window.top) {
        return false;
      }
      resolveTrackContent(msg.trackId)
        .then(({ content, format, track }) => {
          sendResponse({
            ok: true,
            content,
            format,
            lang: track.lang,
            label: track.label,
            meta: extractMediaMetadata(),
          });
        })
        .catch((err) => {
          sendResponse({ ok: false, error: String(err.message || err) });
        });
      return true; // async
    }

    if (msg.type === "ATTACH_SUBTITLES") {
      const videos = scanVideos();
      const targetVideo =
        (msg.videoId && videoMap.get(msg.videoId)) ||
        (videos.length > 0 ? videoMap.get(videos[0].id) : null);

      if (!targetVideo) {
        if (window !== window.top) return false;
        sendResponse({ ok: false, error: "No video element detected on this page." });
        return false;
      }

      renderer.attach(targetVideo, msg.cues || [], {
        label: msg.label || "",
        lang: msg.lang || "",
        entryId: msg.entryId || null,
      });
      sendResponse({ ok: true, videoId: targetVideo.__dsVideoId });
      return false;
    }

    if (msg.type === "UPDATE_SUBTITLES") {
      renderer.updateCues(msg.cues || [], {
        label: msg.label,
        lang: msg.lang,
        entryId: msg.entryId,
      });
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "GET_PRIME_SEASON") {
      if (window !== window.top) return false;
      callMainWorld("GET_PRIME_SEASON", {}, 5000)
        .then((res) => sendResponse({ ok: true, state: res.state }))
        .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
      return true;
    }

    if (msg.type === "FETCH_PRIME_EPISODE_SUBTITLE") {
      if (window !== window.top) return false;
      callMainWorld(
        "FETCH_PRIME_EPISODE_SUBTITLE",
        { mediaId: msg.mediaId, preferredLang: msg.preferredLang || "en" },
        25000
      )
        .then((res) =>
          sendResponse({
            ok: true,
            mediaId: res.mediaId,
            content: res.content,
            format: res.format,
            sourceLang: res.sourceLang,
            trackLabel: res.trackLabel,
          })
        )
        .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
      return true;
    }

    if (msg.type === "CLEAR_TRACKS") {
      capturedTracks.clear();
      stickyDomMeta = { title: "", episodeInfo: "" };
      currentPlaybackSignature = "";
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "CLEAR_SUBTITLES") {
      renderer.clear();
      renderer.setStatus("");
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "SET_OVERLAY_STATUS") {
      const videos = scanVideos();
      if (window !== window.top && videos.length === 0 && !renderer.video) {
        return false;
      }
      renderer.setStatus(msg.text || "", msg.kind || "working", msg.autoHideMs || 0, msg.videoId || null);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "UPDATE_SETTINGS") {
      settings = { ...settings, ...(msg.settings || {}) };
      chrome.storage.local.set({ dsSettings: settings });
      renderer.applySettings();
      sendResponse({ ok: true, settings });
      return false;
    }

    return false;
  });
})();
