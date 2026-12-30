/**
 * Dynamic Subtitles — MV3 Service Worker.
 *
 * Proxies requests to the local Python bridge (127.0.0.1:48721) so streaming
 * sites' strict CSP/CORS never block calls, and streams partial translated
 * subtitle chunks straight into the active video tab as soon as each chunk finishes.
 */

importScripts("shared-library.js");

const BRIDGE_BASE = "http://127.0.0.1:48721";

// tabId -> { jobId, videoId, targetLang, targetLangName, timerId, lastCompletedChunks }
const activeTabJobs = new Map();

// Active season batch state (fetching subtitles in browser -> translating in local bridge)
let activeSeasonBatch = null; // { phase: "fetching"|"running"|"completed"|"cancelled"|"failed", tabId, batchId, title, seasonLabel, targetLang, targetLangName, fetchedCount, totalToFetch, fetchErrors, batchSnapshot, timerId, cancelled }

async function bridgeFetch(path, options = {}) {
  const url = `${BRIDGE_BASE}${path}`;
  const resp = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    data = { raw: text };
  }
  if (!resp.ok) {
    throw new Error((data && data.error) || `Bridge HTTP ${resp.status}`);
  }
  return data;
}

function setBadge(tabId, text, color = "#6366f1") {
  try {
    chrome.action.setBadgeText({ tabId, text: text || "" });
    if (text) chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch (_) {}
}

function sendTabStatus(tabId, text, kind = "working", autoHideMs = 0, videoId = null) {
  chrome.tabs
    .sendMessage(tabId, {
      type: "SET_OVERLAY_STATUS",
      text,
      kind,
      autoHideMs,
      videoId,
    })
    .catch(() => {});
}

function stopTabJobPolling(tabId) {
  const existing = activeTabJobs.get(tabId);
  if (existing && existing.timerId) {
    clearTimeout(existing.timerId);
  }
  activeTabJobs.delete(tabId);
}

async function pollJobOnce(tabId) {
  const tracked = activeTabJobs.get(tabId);
  if (!tracked) return;

  try {
    const job = await bridgeFetch(`/api/jobs/${tracked.jobId}`);
    tracked.latestJob = job;

    const pct =
      job.total_chunks > 0
        ? Math.round((job.completed_chunks / job.total_chunks) * 100)
        : 0;

    // Push live chunks directly to the video overlay as soon as Chunk 1 (or any new chunk) finishes!
    if (
      job.completed_chunks > tracked.lastCompletedChunks ||
      job.status === "completed"
    ) {
      tracked.lastCompletedChunks = job.completed_chunks;
      if (Array.isArray(job.cues) && job.cues.length > 0) {
        const label =
          job.status === "completed"
            ? `${job.target_lang_name} (Saved)`
            : `${job.target_lang_name} (${pct}%)`;
        chrome.tabs
          .sendMessage(tabId, {
            type: "ATTACH_SUBTITLES",
            videoId: tracked.videoId,
            cues: job.cues,
            label,
            lang: job.target_lang,
            entryId: job.entry ? job.entry.id : null,
          })
          .catch(() => {});
      }
    }

    if (job.status === "running") {
      setBadge(tabId, `${pct}%`, "#6366f1");
      const statusMsg =
        job.completed_chunks > 0
          ? `${job.target_lang_name} subtitles live • ${pct}% (${job.completed_chunks}/${job.total_chunks})`
          : `Translating to ${job.target_lang_name}… (Chunk 1/${job.total_chunks})`;
      sendTabStatus(tabId, statusMsg, "working", 0, tracked.videoId);
      tracked.timerId = setTimeout(() => pollJobOnce(tabId), 1200);
    } else if (job.status === "completed") {
      setBadge(tabId, (job.target_lang || "OK").toUpperCase().slice(0, 3), "#10b981");
      sendTabStatus(tabId, `${job.target_lang_name} subtitles saved & ready`, "ok", 3500, tracked.videoId);
      activeTabJobs.delete(tabId);
    } else {
      setBadge(tabId, "ERR", "#ef4444");
      sendTabStatus(tabId, `Translation ${job.status}`, "err", 4000, tracked.videoId);
      activeTabJobs.delete(tabId);
    }
  } catch (_) {
    // Keep retrying briefly in case of transient hiccup
    if (activeTabJobs.has(tabId)) {
      tracked.timerId = setTimeout(() => pollJobOnce(tabId), 2000);
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stopSeasonBatchPolling() {
  if (activeSeasonBatch && activeSeasonBatch.timerId) {
    clearTimeout(activeSeasonBatch.timerId);
    activeSeasonBatch.timerId = null;
  }
}

async function pollSeasonBatchOnce() {
  if (!activeSeasonBatch || !activeSeasonBatch.batchId) return;
  const state = activeSeasonBatch;
  try {
    const snap = await bridgeFetch(`/api/batch/${encodeURIComponent(state.batchId)}`);
    state.batchSnapshot = snap;
    state.phase = snap.status;

    const badgeTab = state.tabId;
    if (snap.status === "running") {
      const activeEp = snap.items[snap.current_index];
      const epLabel = activeEp ? activeEp.episode_info || `Ep ${snap.current_index + 1}` : "";
      setBadge(badgeTab, `${snap.done_count}/${snap.total_count}`, "#8b5cf6");
      if (!activeTabJobs.has(badgeTab)) {
        sendTabStatus(
          badgeTab,
          `Season ${snap.target_lang_name}: ${epLabel} (${snap.done_count}/${snap.total_count})`,
          "working",
          0
        );
      }
      state.timerId = setTimeout(pollSeasonBatchOnce, 1500);
    } else if (snap.status === "completed") {
      setBadge(badgeTab, "OK", "#10b981");
      if (!activeTabJobs.has(badgeTab)) {
        sendTabStatus(
          badgeTab,
          `Season complete: ${snap.translated_count} translated, ${snap.cached_count} cached`,
          "ok",
          4500
        );
      }
      state.timerId = null;
    } else {
      setBadge(badgeTab, snap.status === "cancelled" ? "" : "ERR", "#ef4444");
      if (!activeTabJobs.has(badgeTab)) {
        sendTabStatus(badgeTab, `Season batch ${snap.status}`, "err", 3500);
      }
      state.timerId = null;
    }
  } catch (_) {
    if (activeSeasonBatch === state && state.phase === "running") {
      state.timerId = setTimeout(pollSeasonBatchOnce, 2500);
    }
  }
}

async function runSeasonBatchWorkflow(params) {
  const {
    tabId,
    title,
    seasonLabel,
    targetLang,
    targetLangName,
    preferredSourceLang,
    pageUrl,
    force,
    episodes,
  } = params;

  stopSeasonBatchPolling();
  const state = {
    phase: "fetching",
    tabId,
    batchId: null,
    title,
    seasonLabel,
    targetLang,
    targetLangName,
    fetchedCount: 0,
    totalToFetch: episodes.length,
    currentFetchingLabel: "",
    fetchErrors: [],
    batchSnapshot: null,
    timerId: null,
    cancelled: false,
  };
  activeSeasonBatch = state;

  setBadge(tabId, `0/${episodes.length}`, "#8b5cf6");
  if (!activeTabJobs.has(tabId)) {
    sendTabStatus(tabId, `Fetching season subtitles (0/${episodes.length})…`, "working", 0);
  }

  const readyEpisodes = [];
  for (let i = 0; i < episodes.length; i++) {
    if (state.cancelled) {
      state.phase = "cancelled";
      setBadge(tabId, "");
      return;
    }
    const ep = episodes[i];
    state.currentFetchingLabel = ep.episodeInfo || `Episode ${ep.episodeNumber || i + 1}`;
    try {
      const res = await chrome.tabs.sendMessage(tabId, {
        type: "FETCH_PRIME_EPISODE_SUBTITLE",
        mediaId: ep.mediaId,
        preferredLang: preferredSourceLang || "en",
      });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || "Could not fetch subtitle");
      }
      readyEpisodes.push({
        media_id: ep.mediaId,
        episode_info: ep.episodeInfo || `E${String(ep.episodeNumber || i + 1).padStart(2, "0")}`,
        source_lang: res.sourceLang || preferredSourceLang || "en",
        format: res.format || "ttml",
        content: res.content,
        page_url: pageUrl || "",
      });
    } catch (err) {
      state.fetchErrors.push({
        media_id: ep.mediaId,
        episode_info: ep.episodeInfo || ep.mediaId,
        error: String(err && err.message ? err.message : err),
      });
    }
    state.fetchedCount = i + 1;
    if (!activeTabJobs.has(tabId)) {
      sendTabStatus(
        tabId,
        `Fetching season subtitles (${state.fetchedCount}/${episodes.length})…`,
        "working",
        0
      );
    }
    if (i < episodes.length - 1 && !state.cancelled) {
      await sleep(220);
    }
  }

  if (state.cancelled) {
    state.phase = "cancelled";
    setBadge(tabId, "");
    return;
  }

  if (readyEpisodes.length === 0) {
    state.phase = "failed";
    setBadge(tabId, "ERR", "#ef4444");
    const firstErr = state.fetchErrors[0]?.error || "Could not fetch subtitles for any selected episode.";
    if (!activeTabJobs.has(tabId)) {
      sendTabStatus(tabId, firstErr, "err", 4500);
    }
    return;
  }

  try {
    const batchSnap = await bridgeFetch("/api/batch/translate", {
      method: "POST",
      body: JSON.stringify({
        title,
        season_label: seasonLabel,
        target_lang: targetLang,
        target_lang_name: targetLangName,
        platform: "primevideo",
        force: Boolean(force),
        episodes: readyEpisodes,
      }),
    });
    state.batchId = batchSnap.batch_id;
    state.batchSnapshot = batchSnap;
    state.phase = batchSnap.status || "running";
    pollSeasonBatchOnce();
  } catch (err) {
    state.phase = "failed";
    state.fetchErrors.push({ episode_info: "Server", error: String(err.message || err) });
    setBadge(tabId, "ERR", "#ef4444");
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  stopTabJobPolling(tabId);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === "BRIDGE_REQUEST") {
    bridgeFetch(msg.path, {
      method: msg.method || "GET",
      body: msg.body !== undefined ? JSON.stringify(msg.body) : undefined,
    })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "START_TAB_TRANSLATION") {
    const { tabId, videoId, payload } = msg;
    bridgeFetch("/api/translate", {
      method: "POST",
      body: JSON.stringify(payload),
    })
      .then(async (data) => {
        if (data.cached) {
          // Instant hit from translation repository!
          await chrome.tabs
            .sendMessage(tabId, {
              type: "ATTACH_SUBTITLES",
              videoId,
              cues: data.cues,
              label: `${data.entry.target_lang_name} (Repo)`,
              lang: data.entry.target_lang,
              entryId: data.entry.id,
            })
            .catch(() => {});
          setBadge(tabId, (data.entry.target_lang || "OK").toUpperCase().slice(0, 3), "#10b981");
          sendResponse({ ok: true, data });
          return;
        }

        // Start live background chunk streaming into the tab
        stopTabJobPolling(tabId);
        activeTabJobs.set(tabId, {
          jobId: data.job_id,
          videoId,
          targetLang: data.target_lang,
          targetLangName: data.target_lang_name,
          timerId: null,
          lastCompletedChunks: 0,
          latestJob: data,
        });
        setBadge(tabId, "0%", "#6366f1");
        sendTabStatus(
          tabId,
          `Translating to ${data.target_lang_name}… (Chunk 1/${data.total_chunks})`,
          "working",
          0,
          videoId
        );
        pollJobOnce(tabId);
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: String(err.message || err) });
      });
    return true;
  }

  if (msg.type === "GET_TAB_JOB") {
    const tracked = activeTabJobs.get(msg.tabId);
    if (!tracked) {
      sendResponse({ ok: true, job: null });
      return false;
    }
    bridgeFetch(`/api/jobs/${tracked.jobId}?cues=0`)
      .then((job) => sendResponse({ ok: true, job }))
      .catch(() => sendResponse({ ok: true, job: tracked.latestJob || null }));
    return true;
  }

  if (msg.type === "CANCEL_TAB_JOB") {
    const tracked = activeTabJobs.get(msg.tabId);
    if (!tracked) {
      sendResponse({ ok: true });
      return false;
    }
    const jobId = tracked.jobId;
    stopTabJobPolling(msg.tabId);
    setBadge(msg.tabId, "");
    sendTabStatus(msg.tabId, "Translation cancelled", "err", 2500, tracked.videoId);
    bridgeFetch(`/api/jobs/${jobId}/cancel`, { method: "POST", body: "{}" })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "LOAD_REPO_ENTRY") {
    const { tabId, videoId, entryId } = msg;
    bridgeFetch(`/api/entries/${encodeURIComponent(entryId)}`)
      .then(async (data) => {
        await chrome.tabs
          .sendMessage(tabId, {
            type: "ATTACH_SUBTITLES",
            videoId,
            cues: data.cues,
            label: `${data.entry.target_lang_name} (Repo)`,
            lang: data.entry.target_lang,
            entryId: data.entry.id,
          })
          .catch(() => {});
        setBadge(tabId, (data.entry.target_lang || "OK").toUpperCase().slice(0, 3), "#10b981");
        sendResponse({ ok: true, data });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "GET_SHARED_CATALOG") {
    getSharedEntries()
      .then((entries) => sendResponse({ ok: true, data: { entries } }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "GET_SHARED_SRT") {
    loadSharedSrt(msg.entryId)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "LOAD_SHARED_ENTRY") {
    const { tabId, videoId, entryId } = msg;
    loadSharedCues(entryId)
      .then(async ({ entry, cues }) => {
        const attached = await chrome.tabs.sendMessage(tabId, {
          type: "ATTACH_SUBTITLES",
          videoId,
          cues,
          label: `${entry.target_lang_name} (Shared)`,
          lang: entry.target_lang,
          entryId: entry.id,
        });
        if (!attached || !attached.ok) {
          throw new Error((attached && attached.error) || "No video found on this tab.");
        }
        setBadge(tabId, (entry.target_lang || "OK").toUpperCase().slice(0, 3), "#10b981");
        sendResponse({ ok: true, data: { entry } });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  if (msg.type === "START_SEASON_BATCH") {
    runSeasonBatchWorkflow(msg);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "GET_SEASON_BATCH") {
    (async () => {
      if (activeSeasonBatch) {
        if (activeSeasonBatch.batchId && activeSeasonBatch.phase === "running") {
          try {
            activeSeasonBatch.batchSnapshot = await bridgeFetch(
              `/api/batch/${encodeURIComponent(activeSeasonBatch.batchId)}`
            );
            activeSeasonBatch.phase = activeSeasonBatch.batchSnapshot.status;
          } catch (_) {}
        }
        sendResponse({ ok: true, seasonBatch: activeSeasonBatch });
        return;
      }
      // Fallback: check server in case service worker restarted while a batch is still running!
      try {
        const data = await bridgeFetch("/api/batch");
        const running = (data.batches || []).find((b) => b.status === "running");
        if (running) {
          sendResponse({
            ok: true,
            seasonBatch: {
              phase: running.status,
              batchId: running.batch_id,
              title: running.title,
              seasonLabel: running.season_label,
              targetLang: running.target_lang,
              targetLangName: running.target_lang_name,
              fetchedCount: running.total_count,
              totalToFetch: running.total_count,
              fetchErrors: [],
              batchSnapshot: running,
            },
          });
          return;
        }
      } catch (_) {}
      sendResponse({ ok: true, seasonBatch: null });
    })();
    return true;
  }

  if (msg.type === "CANCEL_SEASON_BATCH") {
    if (activeSeasonBatch) {
      activeSeasonBatch.cancelled = true;
      stopSeasonBatchPolling();
      const bid = activeSeasonBatch.batchId;
      activeSeasonBatch.phase = "cancelled";
      if (activeSeasonBatch.tabId) setBadge(activeSeasonBatch.tabId, "");
      if (bid) {
        bridgeFetch(`/api/batch/${encodeURIComponent(bid)}/cancel`, { method: "POST", body: "{}" })
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: true }));
        return true;
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
