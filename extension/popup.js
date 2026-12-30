/**
 * Dynamic Subtitles — Popup UI Controller (Substital-inspired UX).
 */

const BRIDGE_BASE = "http://127.0.0.1:48721";

const FALLBACK_LANGUAGES = [
  { code: "el", name: "Greek", native: "Ελληνικά" },
  { code: "es", name: "Spanish", native: "Español" },
  { code: "fr", name: "French", native: "Français" },
  { code: "de", name: "German", native: "Deutsch" },
  { code: "it", name: "Italian", native: "Italiano" },
  { code: "pt", name: "Portuguese", native: "Português" },
  { code: "nl", name: "Dutch", native: "Nederlands" },
  { code: "pl", name: "Polish", native: "Polski" },
  { code: "tr", name: "Turkish", native: "Türkçe" },
  { code: "ru", name: "Russian", native: "Русский" },
  { code: "ar", name: "Arabic", native: "العربية" },
  { code: "ja", name: "Japanese", native: "日本語" },
  { code: "ko", name: "Korean", native: "한국어" },
  { code: "zh-Hans", name: "Chinese (Simplified)", native: "简体中文" },
  { code: "en", name: "English", native: "English" },
];

let currentTab = null;
let pageState = null;
let bridgeHealth = null;
let selectedTrackId = null;
let uploadedFileTrack = null; // { name, content, format }
let libraryEntries = [];
let sharedEntries = []; // entries from the public transcripts repository
let sharedError = "";
let jobPollTimer = null;
let isJobRunning = false;
let userEditedTitle = false;
let userEditedEpisode = false;
let lastSeenMediaId = "";

// Prime Video Season Batch state
let primeSeasonState = null;       // { showTitle, seasonNumber, hasPlaybackTemplate, episodes: [...] }
let seasonLookupMap = {};          // mediaId -> catalog entry | null
let selectedSeasonIds = new Set(); // checked mediaIds
let seasonBatchPollTimer = null;
let activeSeasonBatchState = null;

const $ = (id) => document.getElementById(id);

function bridgeRequest(path, method = "GET", body = undefined) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { type: "BRIDGE_REQUEST", path, method, body },
      (resp) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!resp || !resp.ok) {
          reject(new Error((resp && resp.error) || "Bridge unavailable"));
          return;
        }
        resolve(resp.data);
      }
    );
  });
}

function backgroundRequest(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else if (!resp || !resp.ok) reject(new Error((resp && resp.error) || "Request failed"));
      else resolve(resp.data);
    });
  });
}

function sendToTab(msg) {
  return new Promise((resolve, reject) => {
    if (!currentTab || !currentTab.id) {
      reject(new Error("No active tab"));
      return;
    }
    chrome.tabs.sendMessage(currentTab.id, msg, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(resp);
    });
  });
}

function showToast(message, kind = "ok") {
  const el = $("toastBanner");
  el.textContent = message;
  el.className = `banner banner-${kind}`;
  clearTimeout(el.__timer);
  el.__timer = setTimeout(() => el.classList.add("hidden"), 5000);
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "Live / unknown";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------
async function init() {
  bindTabs();
  bindControls();

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs[0] || null;

  await Promise.all([refreshBridgeHealth(), populateLanguages(), refreshPageState()]);
  await Promise.all([refreshLibrary(), checkRepoMatches(), checkActiveJob(), refreshPrimeSeason(), checkActiveSeasonBatch()]);
  await refreshSharedLibrary();
}

function bindTabs() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`panel-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "library") refreshLibrary();
      if (btn.dataset.tab === "season") refreshPrimeSeason();
    });
  });
}

function bindControls() {
  $("rescanBtn").addEventListener("click", async () => {
    await refreshPageState();
    renderSharedMatches();
  });
  $("clearTracksBtn").addEventListener("click", async () => {
    uploadedFileTrack = null;
    selectedTrackId = null;
    try {
      await sendToTab({ type: "CLEAR_TRACKS" });
    } catch (_) {}
    await refreshPageState();
    showToast("Cleared detected tracks. Toggle CC or play the episode to capture fresh subtitles.", "ok");
  });

  $("metaTitleInput").addEventListener("input", () => { userEditedTitle = true; });
  $("metaEpisodeInput").addEventListener("input", () => { userEditedEpisode = true; });

  $("fileUploadInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const ext = (file.name.split(".").pop() || "vtt").toLowerCase();
    uploadedFileTrack = {
      id: `upload:${file.name}`,
      label: `Uploaded: ${file.name}`,
      lang: "src",
      format: ext,
      hasContent: true,
      content: text,
      sourceType: "upload",
      size: text.length,
    };
    selectedTrackId = uploadedFileTrack.id;
    renderTracks();
    showToast(`Loaded "${file.name}" (${Math.round(text.length / 1024)} KB)`, "ok");
  });

  $("targetLangSelect").addEventListener("change", () => {
    const val = $("targetLangSelect").value;
    $("customLangRow").classList.toggle("hidden", val !== "__custom__");
    chrome.storage.local.set({ dsLastTargetLang: val });
  });

  $("translateBtn").addEventListener("click", () => handleTranslateOrCapture(false));
  $("captureOnlyBtn").addEventListener("click", () => handleTranslateOrCapture(true));

  $("cancelJobBtn").addEventListener("click", () => {
    if (!currentTab) return;
    chrome.runtime.sendMessage({ type: "CANCEL_TAB_JOB", tabId: currentTab.id }, () => {
      clearInterval(jobPollTimer);
      setTranslatingUI(false);
      $("jobCard").classList.add("hidden");
      showToast("Translation cancelled.", "warn");
    });
  });

  $("toggleEnabledBtn").addEventListener("click", async () => {
    const cur = pageState?.settings?.enabled ?? true;
    await updateOverlaySettings({ enabled: !cur });
  });

  $("clearOverlayBtn").addEventListener("click", async () => {
    try {
      await sendToTab({ type: "CLEAR_SUBTITLES" });
      await refreshPageState();
    } catch (_) {}
  });

  document.querySelectorAll("[data-offset-delta]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const delta = Number(btn.dataset.offsetDelta || 0);
      const cur = pageState?.settings?.offsetMs || 0;
      await updateOverlaySettings({ offsetMs: Math.max(-10000, Math.min(10000, cur + delta)) });
    });
  });

  $("quickDualToggle").addEventListener("change", (e) => {
    updateOverlaySettings({ dualSubtitles: e.target.checked });
  });

  // Style & Sync tab
  $("offsetSlider").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("offsetVal").textContent = `${v} ms`;
    updateOverlaySettings({ offsetMs: v });
  });
  $("resetOffsetBtn").addEventListener("click", () => updateOverlaySettings({ offsetMs: 0 }));

  $("fontSizeSlider").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("fontSizeVal").textContent = `${v}%`;
    updateOverlaySettings({ fontSizePct: v });
  });

  $("bottomSlider").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("bottomVal").textContent = `${v}%`;
    updateOverlaySettings({ bottomPct: v });
  });

  $("bgOpacitySlider").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("bgOpacityVal").textContent = `${v}%`;
    updateOverlaySettings({ bgOpacity: v });
  });

  $("hideNativeToggle").addEventListener("change", (e) => {
    updateOverlaySettings({ hideNativeCaptions: e.target.checked });
  });

  $("dualSubToggle").addEventListener("change", (e) => {
    updateOverlaySettings({ dualSubtitles: e.target.checked });
  });

  $("librarySearch").addEventListener("input", () => renderLibrary());

  // Prime Video Season tab controls
  $("refreshSeasonBtn").addEventListener("click", () => refreshPrimeSeason(true));
  $("seasonTargetLangSelect").addEventListener("change", () => {
    const val = $("seasonTargetLangSelect").value;
    chrome.storage.local.set({ dsLastTargetLang: val });
    if ($("targetLangSelect").value !== "__custom__" && val) {
      $("targetLangSelect").value = val;
    }
    refreshSeasonLookup(true);
  });
  $("selectUntranslatedBtn").addEventListener("click", () => {
    selectUntranslatedEpisodes();
    renderPrimeSeason();
  });
  $("selectAllEpisodesBtn").addEventListener("click", () => {
    selectedSeasonIds = new Set((primeSeasonState?.episodes || []).map((e) => e.mediaId));
    renderPrimeSeason();
  });
  $("selectNoneEpisodesBtn").addEventListener("click", () => {
    selectedSeasonIds.clear();
    renderPrimeSeason();
  });
  $("translateSeasonBtn").addEventListener("click", handleStartSeasonBatch);
  $("cancelSeasonBatchBtn").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "CANCEL_SEASON_BATCH" }, () => {
      clearInterval(seasonBatchPollTimer);
      activeSeasonBatchState = null;
      $("seasonBatchCard").classList.add("hidden");
      setSeasonButtonBusy(false);
      showToast("Season batch translation cancelled.", "warn");
      refreshSeasonLookup(false);
    });
  });
}

// ---------------------------------------------------------------------------
// Bridge Health & Languages
// ---------------------------------------------------------------------------
async function refreshBridgeHealth() {
  const pill = $("statusPill");
  const text = $("statusText");
  const banner = $("setupBanner");

  try {
    bridgeHealth = await bridgeRequest("/api/health");
    $("libCount").textContent = String(bridgeHealth.catalog_count || 0);

    if (bridgeHealth.agy_available) {
      pill.className = "status-pill status-ok";
      text.textContent = "agy Ready";
      banner.classList.add("hidden");
    } else {
      pill.className = "status-pill status-warn";
      text.textContent = "agy Missing";
      banner.className = "banner banner-warn";
      banner.innerHTML =
        `Local server is connected, but <strong>Antigravity CLI (<code>agy</code>)</strong> isn't installed yet. ` +
        `Install &amp; sign in once in PowerShell to enable 1-click translation via your subscription:` +
        `<code>irm https://antigravity.google/cli/install.ps1 | iex</code>`;
    }
  } catch (_) {
    bridgeHealth = null;
    pill.className = "status-pill status-err";
    text.textContent = "Server Offline";
    banner.className = "banner banner-err";
    banner.innerHTML =
      `Shared subtitles still work, but translating new ones needs the local bridge server ` +
      `(<strong>127.0.0.1:48721</strong>). Start it from your repository:` +
      `<code>python -m server.server</code>`;
  }
}

async function populateLanguages() {
  let langs = FALLBACK_LANGUAGES;
  try {
    const data = await bridgeRequest("/api/languages");
    if (data && Array.isArray(data.languages) && data.languages.length > 0) {
      langs = data.languages;
    }
  } catch (_) {}

  const sel = $("targetLangSelect");
  const seasonSel = $("seasonTargetLangSelect");
  sel.innerHTML = "";
  seasonSel.innerHTML = "";
  for (const l of langs) {
    const opt = document.createElement("option");
    opt.value = l.code;
    opt.dataset.name = l.name;
    opt.textContent = `${l.name} — ${l.native} (${l.code})`;
    sel.appendChild(opt);
    seasonSel.appendChild(opt.cloneNode(true));
  }
  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "Other language…";
  sel.appendChild(customOpt);

  chrome.storage.local.get(["dsLastTargetLang"], (res) => {
    const saved = res && res.dsLastTargetLang;
    if (saved && Array.from(sel.options).some((o) => o.value === saved)) {
      sel.value = saved;
    } else {
      sel.value = "el";
    }
    seasonSel.value =
      saved && saved !== "__custom__" && Array.from(seasonSel.options).some((o) => o.value === saved)
        ? saved
        : "el";
    $("customLangRow").classList.toggle("hidden", sel.value !== "__custom__");
  });
}

// ---------------------------------------------------------------------------
// Page Video & Subtitle Detection
// ---------------------------------------------------------------------------
async function refreshPageState() {
  try {
    pageState = await sendToTab({ type: "GET_PAGE_STATE" });
  } catch (_) {
    pageState = null;
  }

  if (!pageState || !pageState.ok) {
    $("pageTitle").textContent = currentTab?.title || "Unsupported page";
    $("videoSelect").innerHTML = `<option value="">No video accessible on this tab</option>`;
    $("videoHint").textContent = "Open a video page (e.g. Prime Video, YouTube, Netflix) and reload if you just installed the extension.";
    renderTracks();
    return;
  }

  const meta = pageState.meta || {};
  if (meta.media_id && lastSeenMediaId && meta.media_id !== lastSeenMediaId) {
    userEditedEpisode = false;
    $("metaEpisodeInput").value = "";
  }
  if (meta.media_id) lastSeenMediaId = meta.media_id;

  const fullHeaderTitle = meta.episode_info
    ? `${meta.episode_info} • ${meta.title}`
    : meta.title || "Video Page";
  $("pageTitle").textContent = fullHeaderTitle;
  $("pageTitle").title = fullHeaderTitle;
  if (!userEditedTitle && meta.title) $("metaTitleInput").value = meta.title;
  if (!userEditedEpisode && meta.episode_info) $("metaEpisodeInput").value = meta.episode_info;

  // Videos dropdown
  const vSel = $("videoSelect");
  vSel.innerHTML = "";
  const videos = pageState.videos || [];
  if (videos.length === 0) {
    vSel.innerHTML = `<option value="">No &lt;video&gt; detected yet</option>`;
    $("videoHint").textContent = "Start playing the episode, then click Rescan.";
  } else {
    videos.forEach((v, idx) => {
      const opt = document.createElement("option");
      opt.value = v.id;
      const dims = v.width && v.height ? `${v.width}×${v.height}` : "Video";
      const dur = formatDuration(v.duration);
      opt.textContent = `Video #${idx + 1} (${dims} • ${dur})${v.isActiveOverlay ? " ★" : ""}`;
      vSel.appendChild(opt);
    });
    $("videoHint").textContent = `${videos.length} video element${videos.length === 1 ? "" : "s"} detected on page.`;
  }

  // Active overlay strip
  syncSettingsUI(pageState.settings || {});
  const overlay = pageState.activeOverlay || {};
  if (overlay.active) {
    $("activeStrip").classList.remove("hidden");
    $("activeLabel").textContent = overlay.label || `${overlay.cueCount} cues active`;
  } else {
    $("activeStrip").classList.add("hidden");
  }

  renderTracks();
}

function getAllTracks() {
  const list = [...((pageState && pageState.tracks) || [])];
  if (uploadedFileTrack) list.unshift(uploadedFileTrack);
  return list;
}

function renderTracks() {
  const container = $("tracksList");
  const hint = $("tracksHint");
  const tracks = getAllTracks();

  if (tracks.length === 0) {
    container.innerHTML = `<div class="empty-state">No subtitles intercepted yet.<br/>Play the video (or toggle CC once on Prime Video) or upload a .vtt/.srt file.</div>`;
    hint.textContent = "";
    selectedTrackId = null;
    return;
  }

  // Auto-select English or first ready track if nothing selected yet
  if (!selectedTrackId || !tracks.some((t) => t.id === selectedTrackId)) {
    const preferred =
      tracks.find((t) => /^en\b/i.test(t.lang || "") && t.hasContent) ||
      tracks.find((t) => /^en\b/i.test(t.lang || "")) ||
      tracks.find((t) => t.hasContent) ||
      tracks[0];
    selectedTrackId = preferred.id;
  }

  container.innerHTML = "";
  for (const t of tracks) {
    const div = document.createElement("div");
    div.className = `track-item${t.id === selectedTrackId ? " selected" : ""}`;
    const previewHtml = t.preview ? ` • “${escapeHtml(t.preview)}”` : "";
    div.innerHTML = `
      <input type="radio" name="trackRadio" ${t.id === selectedTrackId ? "checked" : ""} />
      <div class="track-info">
        <div class="track-label">${escapeHtml(t.label)}</div>
        <div class="track-sub">${escapeHtml((t.lang || "auto").toUpperCase())} • ${escapeHtml((t.format || "vtt").toUpperCase())} • ${escapeHtml(t.sourceType || "track")}${previewHtml}</div>
      </div>
      <span class="tag ${t.hasContent ? "tag-ready" : ""}">${t.hasContent ? "Ready" : "Fetch"}</span>
    `;
    div.addEventListener("click", () => {
      selectedTrackId = t.id;
      renderTracks();
    });
    container.appendChild(div);
  }

  hint.textContent = `${tracks.length} subtitle track${tracks.length === 1 ? "" : "s"} available.`;
}

// ---------------------------------------------------------------------------
// Repository Auto-Match for Current Episode
// ---------------------------------------------------------------------------
async function checkRepoMatches() {
  if (!bridgeHealth || !pageState || !pageState.meta || !pageState.meta.media_id) {
    $("repoMatchCard").classList.add("hidden");
    return;
  }
  try {
    const data = await bridgeRequest("/api/lookup", "POST", {
      media_id: pageState.meta.media_id,
    });
    const matches = (data && data.matches) || [];
    if (matches.length === 0) {
      $("repoMatchCard").classList.add("hidden");
      return;
    }
    $("repoMatchCard").classList.remove("hidden");
    const list = $("repoMatchList");
    list.innerHTML = "";
    for (const m of matches) {
      const row = document.createElement("div");
      row.className = "lib-item";
      const epLine = m.episode_info
        ? `<div class="lib-episode">${escapeHtml(m.episode_info)}</div>`
        : "";
      row.innerHTML = `
        <div class="lib-info">
          <div class="lib-title" title="${escapeHtml(m.title)}">${escapeHtml(m.target_lang_name)} (${escapeHtml(m.target_lang)})</div>
          ${epLine}
          <div class="lib-meta">${m.cue_count} cues</div>
        </div>
        <div class="lib-actions">
          <button class="btn btn-xs btn-primary">Play</button>
        </div>
      `;
      row.querySelector("button").addEventListener("click", () => loadRepoEntryOntoVideo(m.id));
      list.appendChild(row);
    }
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Translate & Play (or Capture Source Only)
// ---------------------------------------------------------------------------
function getSelectedTargetLanguage() {
  const sel = $("targetLangSelect");
  if (sel.value === "__custom__") {
    const raw = $("customLangInput").value.trim() || "Greek";
    const code = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 12) || "custom";
    return { code, name: raw };
  }
  const opt = sel.options[sel.selectedIndex];
  return {
    code: sel.value,
    name: (opt && opt.dataset.name) || sel.value,
  };
}

async function resolveSelectedTrackPayload() {
  if (!selectedTrackId) {
    throw new Error("Select a detected subtitle track or upload a subtitle file first.");
  }
  if (uploadedFileTrack && selectedTrackId === uploadedFileTrack.id) {
    return {
      content: uploadedFileTrack.content,
      format: uploadedFileTrack.format,
      source_lang: "en",
    };
  }
  const resp = await sendToTab({ type: "FETCH_TRACK_CONTENT", trackId: selectedTrackId });
  if (!resp || !resp.ok) {
    throw new Error((resp && resp.error) || "Could not download the selected subtitle track.");
  }
  return {
    content: resp.content,
    format: resp.format,
    source_lang: resp.lang || "en",
    meta: resp.meta || null,
  };
}

function setTranslatingUI(running, labelText = "Translating…") {
  isJobRunning = Boolean(running);
  const translateBtn = $("translateBtn");
  const captureBtn = $("captureOnlyBtn");
  const langSelect = $("targetLangSelect");
  const forceCb = $("forceRetranslate");

  translateBtn.disabled = isJobRunning;
  captureBtn.disabled = isJobRunning;
  langSelect.disabled = isJobRunning;
  forceCb.disabled = isJobRunning;

  if (isJobRunning) {
    translateBtn.classList.add("is-translating");
    translateBtn.innerHTML = `<span class="spinner"></span><span>${escapeHtml(labelText)}</span>`;
  } else {
    translateBtn.classList.remove("is-translating");
    translateBtn.textContent = "Translate & Play";
  }
}

async function handleTranslateOrCapture(captureOnly) {
  if (isJobRunning) return;
  if (!bridgeHealth) {
    showToast("Start the local bridge server first (python -m server.server).", "err");
    return;
  }

  const translateBtn = $("translateBtn");
  const captureBtn = $("captureOnlyBtn");
  const lang = getSelectedTargetLanguage();

  if (captureOnly) {
    translateBtn.disabled = true;
    captureBtn.disabled = true;
  } else {
    setTranslatingUI(true, `Starting ${lang.name}…`);
  }

  let startedAsyncJob = false;
  try {
    const trackData = await resolveSelectedTrackPayload();
    // Merge freshest metadata captured when fetching the track
    if (trackData.meta && pageState) {
      pageState.meta = { ...(pageState.meta || {}), ...trackData.meta };
      if (!userEditedTitle && trackData.meta.title) $("metaTitleInput").value = trackData.meta.title;
      if (!userEditedEpisode && trackData.meta.episode_info) $("metaEpisodeInput").value = trackData.meta.episode_info;
    }
    const meta = (pageState && pageState.meta) || {};
    const title = $("metaTitleInput").value.trim() || meta.title || "Untitled Video";
    const episodeInfo = $("metaEpisodeInput").value.trim() || meta.episode_info || "";

    if (captureOnly) {
      const ing = await bridgeRequest("/api/ingest", "POST", {
        content: trackData.content,
        format: trackData.format,
        source_lang: trackData.source_lang,
        title,
        episode_info: episodeInfo,
        platform: meta.platform || "web",
        media_id: meta.media_id || "",
        page_url: meta.page_url || currentTab?.url || "",
        save_source: true,
      });
      const epTag = episodeInfo ? ` (${episodeInfo})` : "";
      showToast(`Saved ${ing.cue_count} source cues${epTag} to sources/.`, "ok");
      return;
    }

    const videoId = $("videoSelect").value || null;
    const payload = {
      content: trackData.content,
      format: trackData.format,
      source_lang: trackData.source_lang,
      target_lang: lang.code,
      target_lang_name: lang.name,
      title,
      episode_info: episodeInfo,
      platform: meta.platform || "web",
      media_id: meta.media_id || "",
      page_url: meta.page_url || currentTab?.url || "",
      force: $("forceRetranslate").checked,
    };

    const resp = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          type: "START_TAB_TRANSLATION",
          tabId: currentTab.id,
          videoId,
          payload,
        },
        (r) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else if (!r || !r.ok) reject(new Error((r && r.error) || "Translation failed"));
          else resolve(r.data);
        }
      );
    });

    if (resp.cached) {
      showToast(`Loaded cached ${resp.entry.target_lang_name} subtitles from repository!`, "ok");
      await refreshPageState();
    } else {
      startedAsyncJob = true;
      showToast(`Translating ${resp.total_cues} cues into ${lang.name} via Antigravity…`, "ok");
      renderJobProgress(resp);
      startJobUIPolling();
    }
  } catch (err) {
    showToast(String(err.message || err), "err");
  } finally {
    if (!startedAsyncJob) {
      setTranslatingUI(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Live Translation Job Progress
// ---------------------------------------------------------------------------
async function checkActiveJob() {
  if (!currentTab) return;
  chrome.runtime.sendMessage({ type: "GET_TAB_JOB", tabId: currentTab.id }, (resp) => {
    if (resp && resp.ok && resp.job) {
      renderJobProgress(resp.job);
      if (resp.job.status === "running") {
        startJobUIPolling();
      }
    }
  });
}

function startJobUIPolling() {
  clearInterval(jobPollTimer);
  jobPollTimer = setInterval(() => {
    if (!currentTab) return;
    chrome.runtime.sendMessage({ type: "GET_TAB_JOB", tabId: currentTab.id }, async (resp) => {
      const job = resp && resp.ok ? resp.job : null;
      if (!job) {
        clearInterval(jobPollTimer);
        setTranslatingUI(false);
        $("jobCard").classList.add("hidden");
        await Promise.all([refreshPageState(), refreshLibrary()]);
        return;
      }
      renderJobProgress(job);
      if (job.status !== "running") {
        clearInterval(jobPollTimer);
        await Promise.all([refreshPageState(), refreshLibrary()]);
      }
    });
  }, 1000);
}

function renderJobProgress(job) {
  const card = $("jobCard");
  card.classList.remove("hidden");
  const pct = job.total_chunks > 0 ? Math.round((job.completed_chunks / job.total_chunks) * 100) : 0;
  // Show a small minimum visible fill bar (6%) while Chunk 1 is actively running
  const barPct = job.status === "running" ? Math.max(6, pct) : pct;
  $("jobProgressFill").style.width = `${barPct}%`;

  if (job.status === "running") {
    const btnText =
      job.completed_chunks > 0
        ? `Translating ${job.target_lang_name}… (${pct}%)`
        : `Translating ${job.target_lang_name}… (Chunk 1/${job.total_chunks})`;
    setTranslatingUI(true, btnText);
    $("jobTitle").innerHTML = `<span class="job-live-dot"></span>Translating to ${escapeHtml(job.target_lang_name)} (${pct}%)`;
    $("jobSub").textContent =
      job.completed_chunks > 0
        ? `Chunk ${job.completed_chunks}/${job.total_chunks} live on video (${job.translated_cues}/${job.total_cues} cues)…`
        : `Chunk 1/${job.total_chunks} running via agy — subtitles appear on video as soon as Chunk 1 finishes…`;
  } else if (job.status === "completed") {
    setTranslatingUI(false);
    $("jobTitle").textContent = `✓ Saved ${job.target_lang_name} to repository!`;
    $("jobSub").textContent = `${job.total_cues} cues synced & saved permanently.`;
    setTimeout(() => card.classList.add("hidden"), 4000);
  } else {
    setTranslatingUI(false);
    $("jobTitle").textContent = `Translation ${job.status}`;
    $("jobSub").textContent = job.error || "Check local bridge server logs.";
  }
}

// ---------------------------------------------------------------------------
// Library Tab
// ---------------------------------------------------------------------------
async function refreshLibrary() {
  if (!bridgeHealth) {
    renderLibrary();
    return;
  }
  try {
    const data = await bridgeRequest("/api/catalog");
    libraryEntries = (data && data.entries) || [];
    renderLibrary();
    renderSharedMatches();
  } catch (_) {}
}

function renderLibrary() {
  const q = ($("librarySearch").value || "").trim().toLowerCase();
  const allEntries = [...libraryEntries, ...getSharedOnlyEntries()];
  $("libCount").textContent = String(allEntries.length);
  const filtered = allEntries.filter((e) => {
    if (!q) return true;
    const hay = `${e.title} ${e.episode_info} ${e.target_lang_name} ${e.target_lang} ${e.platform}`.toLowerCase();
    return hay.includes(q);
  });

  const list = $("libraryList");
  if (filtered.length === 0) {
    const emptyText =
      allEntries.length > 0
        ? "No matching translations."
        : sharedError
          ? `Could not reach the shared library: ${escapeHtml(sharedError)}`
          : "No subtitles yet.<br/>Translate your first video on the 'This Page' tab!";
    list.innerHTML = `<div class="empty-state">${emptyText}</div>`;
    return;
  }

  list.innerHTML = "";
  for (const e of filtered) {
    if (e.shared) {
      list.appendChild(createSharedRow(e));
      continue;
    }
    const div = document.createElement("div");
    div.className = "lib-item";
    const epHtml = e.episode_info
      ? `<div class="lib-episode">${escapeHtml(e.episode_info)}</div>`
      : "";
    const fullTitle = e.episode_info ? `${e.title} — ${e.episode_info}` : e.title;
    div.innerHTML = `
      <div class="lib-info">
        <div class="lib-title" title="${escapeHtml(fullTitle)}">${escapeHtml(e.title)}</div>
        ${epHtml}
        <div class="lib-meta">${escapeHtml(e.target_lang_name)} (${escapeHtml(e.target_lang)}) • ${e.cue_count} cues</div>
      </div>
      <div class="lib-actions">
        <button class="btn btn-xs btn-primary" data-act="play">Play</button>
        <a class="btn btn-xs" href="${BRIDGE_BASE}/api/entries/${encodeURIComponent(e.id)}/download?format=srt" target="_blank" title="Download SRT">SRT</a>
        <button class="btn btn-xs btn-danger-ghost" data-act="del" title="Delete">×</button>
      </div>
    `;
    div.querySelector('[data-act="play"]').addEventListener("click", () => loadRepoEntryOntoVideo(e.id));
    div.querySelector('[data-act="del"]').addEventListener("click", async () => {
      try {
        await bridgeRequest(`/api/entries/${encodeURIComponent(e.id)}`, "DELETE");
        await refreshLibrary();
        showToast("Deleted translation from repository.", "ok");
      } catch (err) {
        showToast(String(err.message || err), "err");
      }
    });
    list.appendChild(div);
  }
}

function loadRepoEntryOntoVideo(entryId) {
  const videoId = $("videoSelect").value || null;
  chrome.runtime.sendMessage(
    { type: "LOAD_REPO_ENTRY", tabId: currentTab.id, videoId, entryId },
    async (resp) => {
      if (resp && resp.ok) {
        showToast(`Loaded ${resp.data.entry.target_lang_name} subtitles onto video!`, "ok");
        await refreshPageState();
      } else {
        showToast((resp && resp.error) || "Could not attach subtitles to video.", "err");
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Shared Library (public GitHub repository, works without the bridge)
// ---------------------------------------------------------------------------
async function refreshSharedLibrary() {
  try {
    const data = await backgroundRequest({ type: "GET_SHARED_CATALOG" });
    sharedEntries = data.entries.map((e) => ({ ...e, shared: true }));
    sharedError = "";
  } catch (err) {
    sharedEntries = [];
    sharedError = String(err.message || err);
  }
  renderLibrary();
  renderSharedMatches();
}

function getSharedOnlyEntries() {
  const localIds = new Set(libraryEntries.map((e) => e.id));
  return sharedEntries.filter((e) => !localIds.has(e.id));
}

function renderSharedMatches() {
  const mediaId = pageState?.meta?.media_id;
  const matches = mediaId ? getSharedOnlyEntries().filter((e) => e.media_id === mediaId) : [];
  $("sharedMatchCard").classList.toggle("hidden", matches.length === 0);
  $("sharedMatchList").replaceChildren(...matches.map(createSharedRow));
}

function createSharedRow(e) {
  const row = document.createElement("div");
  row.className = "lib-item";
  const epHtml = e.episode_info ? `<div class="lib-episode">${escapeHtml(e.episode_info)}</div>` : "";
  row.innerHTML = `
    <div class="lib-info">
      <div class="lib-title" title="${escapeHtml(e.title)}">${escapeHtml(e.title)}</div>
      ${epHtml}
      <div class="lib-meta">${escapeHtml(e.target_lang_name)} (${escapeHtml(e.target_lang)}) • ${escapeHtml(e.cue_count)} cues • Shared</div>
    </div>
    <div class="lib-actions">
      <button class="btn btn-xs btn-primary" data-act="play">Play</button>
      <button class="btn btn-xs" data-act="srt" title="Download SRT">SRT</button>
    </div>
  `;
  row.querySelector('[data-act="play"]').addEventListener("click", () => loadSharedEntryOntoVideo(e.id));
  row.querySelector('[data-act="srt"]').addEventListener("click", () => downloadSharedSrt(e.id));
  return row;
}

async function loadSharedEntryOntoVideo(entryId) {
  try {
    const data = await backgroundRequest({
      type: "LOAD_SHARED_ENTRY",
      tabId: currentTab.id,
      videoId: $("videoSelect").value || null,
      entryId,
    });
    showToast(`Loaded shared ${data.entry.target_lang_name} subtitles onto video!`, "ok");
    await refreshPageState();
  } catch (err) {
    showToast(String(err.message || err), "err");
  }
}

async function downloadSharedSrt(entryId) {
  try {
    const { filename, content } = await backgroundRequest({ type: "GET_SHARED_SRT", entryId });
    const url = URL.createObjectURL(new Blob([content], { type: "application/x-subrip" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) {
    showToast(String(err.message || err), "err");
  }
}

// ---------------------------------------------------------------------------
// Bespoke Prime Video: Season Batch Translator
// ---------------------------------------------------------------------------
function isCurrentTabPrimeVideo() {
  const host = (currentTab?.url || "").toLowerCase();
  return (
    pageState?.meta?.platform === "primevideo" ||
    host.includes("primevideo.") ||
    host.includes("amazon.")
  );
}

function getSeasonTargetLanguage() {
  const sel = $("seasonTargetLangSelect");
  const opt = sel.options[sel.selectedIndex];
  return {
    code: sel.value || "el",
    name: (opt && opt.dataset.name) || sel.value || "Greek",
  };
}

function selectUntranslatedEpisodes() {
  selectedSeasonIds.clear();
  for (const ep of primeSeasonState?.episodes || []) {
    if (!seasonLookupMap[ep.mediaId]) {
      selectedSeasonIds.add(ep.mediaId);
    }
  }
}

async function refreshPrimeSeason(resetSelection = false) {
  const isPrime = isCurrentTabPrimeVideo();
  $("seasonTabBtn").classList.toggle("hidden", !isPrime);
  if (!isPrime) return;

  try {
    const resp = await sendToTab({ type: "GET_PRIME_SEASON" });
    if (resp && resp.ok && resp.state) {
      primeSeasonState = resp.state;
    } else {
      primeSeasonState = { platform: "primevideo", episodes: [], hasPlaybackTemplate: false };
    }
  } catch (_) {
    primeSeasonState = { platform: "primevideo", episodes: [], hasPlaybackTemplate: false };
  }

  await refreshSeasonLookup(resetSelection || selectedSeasonIds.size === 0);
}

async function refreshSeasonLookup(autoSelectUntranslated = false) {
  const eps = primeSeasonState?.episodes || [];
  seasonLookupMap = {};
  if (bridgeHealth && eps.length > 0) {
    const lang = getSeasonTargetLanguage();
    try {
      const data = await bridgeRequest("/api/lookup/batch", "POST", {
        target_lang: lang.code,
        items: eps.map((e) => ({ media_id: e.mediaId })),
      });
      seasonLookupMap = (data && data.results) || {};
    } catch (_) {}
  }
  if (autoSelectUntranslated) {
    selectUntranslatedEpisodes();
  }
  renderPrimeSeason();
}

function setSeasonButtonBusy(busy, labelText = "Translating Season…") {
  const btn = $("translateSeasonBtn");
  const sel = $("seasonTargetLangSelect");
  btn.disabled = busy;
  sel.disabled = busy;
  if (busy) {
    btn.classList.add("is-translating");
    btn.innerHTML = `<span class="spinner"></span><span>${escapeHtml(labelText)}</span>`;
  } else {
    btn.classList.remove("is-translating");
    updateSeasonButtonLabel();
  }
}

function updateSeasonButtonLabel() {
  const btn = $("translateSeasonBtn");
  if (btn.classList.contains("is-translating")) return;
  const eps = primeSeasonState?.episodes || [];
  const chosen = eps.filter((e) => selectedSeasonIds.has(e.mediaId));
  const lang = getSeasonTargetLanguage();
  if (eps.length === 0) {
    btn.disabled = true;
    btn.textContent = "No Episodes Detected";
  } else if (chosen.length === 0) {
    btn.disabled = true;
    btn.textContent = `All Selected Episodes Already in ${lang.name}`;
  } else {
    btn.disabled = !bridgeHealth || !primeSeasonState?.hasPlaybackTemplate;
    btn.textContent = `Translate ${chosen.length} Episode${chosen.length === 1 ? "" : "s"} to ${lang.name}`;
  }
}

function renderPrimeSeason() {
  const state = primeSeasonState || { episodes: [], hasPlaybackTemplate: false };
  const eps = state.episodes || [];
  const lang = getSeasonTargetLanguage();

  const seasonTag = state.seasonNumber != null ? `Season ${state.seasonNumber}` : "Season";
  $("seasonHeaderTitle").textContent = state.showTitle
    ? `${state.showTitle} • ${seasonTag}`
    : `Prime Video ${seasonTag}`;

  $("seasonAuthHint").classList.toggle("hidden", state.hasPlaybackTemplate || eps.length === 0);

  const untranslatedCount = eps.filter((e) => !seasonLookupMap[e.mediaId]).length;
  $("seasonPendingCount").textContent = String(untranslatedCount);
  $("seasonSummaryText").textContent =
    eps.length === 0
      ? "Open a Prime Video series page (with episodes listed) and click Refresh."
      : `${eps.length} episodes • ${eps.length - untranslatedCount} in ${lang.name} • ${untranslatedCount} untranslated`;

  // Map live batch status per mediaId if a batch is active
  const liveByMedia = {};
  if (activeSeasonBatchState?.batchSnapshot?.items) {
    for (const it of activeSeasonBatchState.batchSnapshot.items) {
      if (it.media_id) liveByMedia[it.media_id] = it;
    }
  }

  const list = $("seasonEpisodesList");
  if (eps.length === 0) {
    list.innerHTML = `<div class="empty-state">No season episodes detected on this page yet.<br/>Open a Prime Video show detail page or start an episode, then click Refresh.</div>`;
    updateSeasonButtonLabel();
    return;
  }

  list.innerHTML = "";
  for (const ep of eps) {
    const existing = seasonLookupMap[ep.mediaId];
    const live = liveByMedia[ep.mediaId];
    const isChecked = selectedSeasonIds.has(ep.mediaId);

    let badgeCls = "tag";
    let badgeTxt = "Untranslated";
    if (live) {
      if (live.status === "running") {
        badgeCls = "tag tag-running";
        badgeTxt = live.total_chunks > 0 ? `Chunk ${live.completed_chunks}/${live.total_chunks}` : "Translating…";
      } else if (live.status === "completed") {
        badgeCls = "tag tag-ready";
        badgeTxt = "✓ Saved";
      } else if (live.status === "cached") {
        badgeCls = "tag tag-ready";
        badgeTxt = "✓ Cached";
      } else if (live.status === "queued") {
        badgeCls = "tag";
        badgeTxt = "Queued";
      } else if (live.status === "failed") {
        badgeCls = "tag tag-err";
        badgeTxt = "Failed";
      }
    } else if (existing) {
      badgeCls = "tag tag-ready";
      badgeTxt = `✓ ${lang.code.toUpperCase()}`;
    }

    const row = document.createElement("label");
    row.className = `ep-row${existing && !live ? " ep-done" : ""}`;
    row.innerHTML = `
      <input type="checkbox" ${isChecked ? "checked" : ""} />
      <div class="ep-row-info">
        <div class="ep-row-title">${escapeHtml(ep.episodeInfo || `Episode ${ep.episodeNumber}`)}</div>
        <div class="ep-row-sub">${existing ? `${existing.cue_count} cues saved in repo` : "Ready to fetch & translate"}</div>
      </div>
      <span class="${badgeCls}">${escapeHtml(badgeTxt)}</span>
    `;
    const cb = row.querySelector("input");
    cb.addEventListener("change", () => {
      if (cb.checked) selectedSeasonIds.add(ep.mediaId);
      else selectedSeasonIds.delete(ep.mediaId);
      updateSeasonButtonLabel();
    });
    list.appendChild(row);
  }

  updateSeasonButtonLabel();
}

async function handleStartSeasonBatch() {
  if (!bridgeHealth) {
    showToast("Start the local bridge server first (python -m server.server).", "err");
    return;
  }
  const eps = (primeSeasonState?.episodes || []).filter((e) => selectedSeasonIds.has(e.mediaId));
  if (eps.length === 0) return;

  const lang = getSeasonTargetLanguage();
  const force = eps.every((e) => Boolean(seasonLookupMap[e.mediaId]));
  const seasonLabel = primeSeasonState?.seasonNumber != null ? `Season ${primeSeasonState.seasonNumber}` : "";

  setSeasonButtonBusy(true, `Fetching 0/${eps.length}…`);
  chrome.runtime.sendMessage(
    {
      type: "START_SEASON_BATCH",
      tabId: currentTab.id,
      title: primeSeasonState?.showTitle || pageState?.meta?.title || "Prime Video Series",
      seasonLabel,
      targetLang: lang.code,
      targetLangName: lang.name,
      preferredSourceLang: "en",
      pageUrl: currentTab?.url || "",
      force,
      episodes: eps,
    },
    () => {
      showToast(`Started season translation (${eps.length} episode${eps.length === 1 ? "" : "s"} → ${lang.name}).`, "ok");
      startSeasonBatchPolling();
    }
  );
}

async function checkActiveSeasonBatch() {
  chrome.runtime.sendMessage({ type: "GET_SEASON_BATCH" }, (resp) => {
    if (resp && resp.ok && resp.seasonBatch) {
      activeSeasonBatchState = resp.seasonBatch;
      renderSeasonBatchProgress(resp.seasonBatch);
      if (resp.seasonBatch.phase === "fetching" || resp.seasonBatch.phase === "running") {
        startSeasonBatchPolling();
      }
    }
  });
}

function startSeasonBatchPolling() {
  clearInterval(seasonBatchPollTimer);
  const poll = () => {
    chrome.runtime.sendMessage({ type: "GET_SEASON_BATCH" }, async (resp) => {
      const sb = resp && resp.ok ? resp.seasonBatch : null;
      activeSeasonBatchState = sb;
      if (!sb) {
        clearInterval(seasonBatchPollTimer);
        $("seasonBatchCard").classList.add("hidden");
        setSeasonButtonBusy(false);
        return;
      }
      renderSeasonBatchProgress(sb);
      renderPrimeSeason();

      if (sb.phase !== "fetching" && sb.phase !== "running") {
        clearInterval(seasonBatchPollTimer);
        setSeasonButtonBusy(false);
        await Promise.all([refreshLibrary(), refreshSeasonLookup(true)]);
      }
    });
  };
  poll();
  seasonBatchPollTimer = setInterval(poll, 1200);
}

function renderSeasonBatchProgress(sb) {
  const card = $("seasonBatchCard");
  if (!sb) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");

  if (sb.phase === "fetching") {
    $("cancelSeasonBatchBtn").textContent = "Cancel";
    const pct = sb.totalToFetch > 0 ? Math.round((sb.fetchedCount / sb.totalToFetch) * 100) : 0;
    $("seasonBatchProgressFill").style.width = `${Math.max(8, pct)}%`;
    $("seasonBatchTitle").innerHTML = `<span class="job-live-dot"></span>Fetching Episode Subtitles (${sb.fetchedCount}/${sb.totalToFetch})`;
    $("seasonBatchSub").textContent = sb.currentFetchingLabel
      ? `Downloading source track for ${sb.currentFetchingLabel}…`
      : "Downloading source subtitle tracks from Prime Video…";
    setSeasonButtonBusy(true, `Fetching ${sb.fetchedCount}/${sb.totalToFetch}…`);
    return;
  }

  const snap = sb.batchSnapshot;
  if (sb.phase === "running" && snap) {
    $("cancelSeasonBatchBtn").textContent = "Cancel";
    const pct = Math.max(5, snap.percent || 0);
    $("seasonBatchProgressFill").style.width = `${pct}%`;
    const cur = snap.items[snap.current_index];
    const curName = cur ? cur.episode_info : "";
    const chunkInfo = cur && cur.total_chunks > 0 ? ` • Chunk ${cur.completed_chunks}/${cur.total_chunks}` : "";
    $("seasonBatchTitle").innerHTML = `<span class="job-live-dot"></span>Translating Season to ${escapeHtml(snap.target_lang_name)} (${pct}%)`;
    $("seasonBatchSub").textContent = `Episode ${snap.done_count + 1}/${snap.total_count}: ${curName}${chunkInfo}`;
    setSeasonButtonBusy(true, `Translating ${snap.done_count + 1}/${snap.total_count} (${pct}%)`);
    return;
  }

  if (sb.phase === "completed" && snap) {
    $("cancelSeasonBatchBtn").textContent = "Dismiss";
    $("seasonBatchProgressFill").style.width = "100%";
    $("seasonBatchTitle").textContent = `✓ Season saved to repository!`;
    const errNote = sb.fetchErrors?.length ? ` (${sb.fetchErrors.length} unavailable)` : "";
    $("seasonBatchSub").textContent = `${snap.translated_count} translated, ${snap.cached_count} already cached${snap.failed_count ? `, ${snap.failed_count} failed` : ""}${errNote}.`;
    setSeasonButtonBusy(false);
    return;
  }

  $("cancelSeasonBatchBtn").textContent = "Dismiss";
  $("seasonBatchProgressFill").style.width = "0%";
  $("seasonBatchTitle").textContent = `Season batch ${sb.phase}`;
  const firstErr = sb.fetchErrors?.[0]?.error || "Check bridge server logs.";
  $("seasonBatchSub").textContent = firstErr;
  setSeasonButtonBusy(false);
}

// ---------------------------------------------------------------------------
// Style & Sync Settings
// ---------------------------------------------------------------------------
function syncSettingsUI(s) {
  const offset = s.offsetMs ?? 0;
  $("offsetSlider").value = String(offset);
  $("offsetVal").textContent = `${offset} ms`;
  $("quickOffsetReadout").textContent = `${offset >= 0 ? "+" : ""}${offset}ms`;

  const fs = s.fontSizePct ?? 100;
  $("fontSizeSlider").value = String(fs);
  $("fontSizeVal").textContent = `${fs}%`;

  const bottom = s.bottomPct ?? 8;
  $("bottomSlider").value = String(bottom);
  $("bottomVal").textContent = `${bottom}%`;

  const bg = s.bgOpacity ?? 72;
  $("bgOpacitySlider").value = String(bg);
  $("bgOpacityVal").textContent = `${bg}%`;

  $("hideNativeToggle").checked = s.hideNativeCaptions ?? true;
  $("dualSubToggle").checked = s.dualSubtitles ?? false;
  $("quickDualToggle").checked = s.dualSubtitles ?? false;
  $("toggleEnabledBtn").textContent = (s.enabled ?? true) ? "Visible" : "Hidden";
}

async function updateOverlaySettings(patch) {
  if (pageState && pageState.settings) {
    pageState.settings = { ...pageState.settings, ...patch };
    syncSettingsUI(pageState.settings);
  }
  try {
    await sendToTab({ type: "UPDATE_SETTINGS", settings: patch });
  } catch (_) {
    chrome.storage.local.get(["dsSettings"], (res) => {
      chrome.storage.local.set({ dsSettings: { ...(res?.dsSettings || {}), ...patch } });
    });
  }
}

document.addEventListener("DOMContentLoaded", init);
