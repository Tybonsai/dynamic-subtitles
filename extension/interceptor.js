/**
 * Dynamic Subtitles — MAIN-world network interceptor.
 *
 * Runs at document_start in the page's MAIN world so it can passively observe:
 *  1. Direct subtitle downloads (TTML2/DFXP on Prime Video & Netflix, WebVTT, SRT, YouTube timedtext)
 *  2. Streaming playback manifests (Amazon Prime Video GetPlaybackResources, YouTube player JSON, HLS .m3u8)
 *  3. On-demand fetches for discovered manifest subtitle URLs using the page's session context
 *
 * Never mutates or delays the host page's requests.
 */
(() => {
  if (window.__DYNAMIC_SUBTITLES_INTERCEPTOR__) return;
  window.__DYNAMIC_SUBTITLES_INTERCEPTOR__ = true;

  const SOURCE_TAG = "DYNAMIC_SUBTITLES_INTERCEPT";
  const CONTENT_TAG = "DYNAMIC_SUBTITLES_CONTENT";
  const MAX_TEXT_BYTES = 12 * 1024 * 1024; // 12 MB cap
  const pv = window.__DS_PRIMEVIDEO__ || null;

  function harvestPrimeEpisodes(rootObj) {
    if (pv) pv.harvestEpisodesFromObject(rootObj);
  }

  function scanPrimePageTemplates() {
    if (pv) pv.scanPageTemplates();
  }

  function post(payload) {
    try {
      window.postMessage({ source: SOURCE_TAG, ...payload }, "*");
    } catch (_) {
      // Ignore cross-origin postMessage errors
    }
  }

  function guessLangFromUrl(url) {
    if (!url) return "";
    try {
      const u = new URL(url, window.location.href);
      for (const key of ["lang", "tlang", "language", "locale", "srclang"]) {
        const v = u.searchParams.get(key);
        if (v) return v;
      }
      const m = u.pathname.match(/[._/-]([a-z]{2}(?:-[a-zA-Z]{2,4})?)(?:[._/-](?:cc|sdh|forced))?\.(?:vtt|srt|ttml2?|dfxp|xml)$/i);
      if (m) return m[1];
    } catch (_) {
      // ignore
    }
    return "";
  }

  function looksLikeSubtitleUrl(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return (
      /\.(vtt|srt|ttml2?|dfxp)(\?|$)/i.test(lower) ||
      lower.includes("timedtext") ||
      lower.includes("subtitle") ||
      lower.includes("captions") ||
      lower.includes("getplaybackresources") ||
      lower.includes("getvodplaybackresources") ||
      lower.includes("catalogmetadata") ||
      lower.includes("getdetailwidgets") ||
      lower.includes("/youtubei/v1/player") ||
      /\.m3u8(\?|$)/i.test(lower) ||
      (lower.includes("amazon") && (lower.includes(".xml") || lower.includes("ttml") || lower.includes("/dm/"))) ||
      (lower.includes("cloudfront.net") && (lower.includes(".xml") || lower.includes(".ttml") || lower.includes(".vtt"))) ||
      (lower.includes("akamaihd.net") && (lower.includes(".xml") || lower.includes(".ttml") || lower.includes(".vtt"))) ||
      (lower.includes("nflxvideo.net") && lower.includes("?"))
    );
  }

  function detectSubtitleBodyFormat(text, url, contentType) {
    if (!text || text.length < 15 || text.length > MAX_TEXT_BYTES) return null;
    const head = text.trimStart().slice(0, 1400);
    const headLower = head.toLowerCase();
    const ct = (contentType || "").toLowerCase();

    if (head.startsWith("WEBVTT")) return "vtt";
    if (
      (headLower.includes("<tt") && (headLower.includes("ttml") || headLower.includes("ttaf1") || headLower.includes("<p ") || headLower.includes("<body"))) ||
      ct.includes("ttml")
    ) {
      return "ttml";
    }
    if (headLower.includes("<transcript") || headLower.includes("<timedtext")) {
      return "ytxml";
    }
    if (/^\d+\s*\r?\n\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/.test(head)) {
      return "srt";
    }
    if (
      url &&
      url.toLowerCase().includes("timedtext") &&
      head.startsWith("{") &&
      head.includes('"events"')
    ) {
      return "json3";
    }
    return null;
  }

  function resolveUrl(rawUrl, baseUrl) {
    try {
      return new URL(rawUrl, baseUrl || window.location.href).href;
    } catch (_) {
      return rawUrl;
    }
  }

  function inspectManifestBody(text, url, reqMeta = null) {
    if (!text || text.length > MAX_TEXT_BYTES) return;
    const lowerUrl = (url || "").toLowerCase();
    const trimmed = text.trimStart();

    // 1. HLS master playlist (.m3u8) with #EXT-X-MEDIA:TYPE=SUBTITLES
    if (trimmed.startsWith("#EXTM3U") && text.includes("TYPE=SUBTITLES")) {
      const tracks = [];
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith("#EXT-X-MEDIA:") || !line.includes("TYPE=SUBTITLES")) continue;
        const uriM = line.match(/URI="([^"]+)"/);
        if (!uriM) continue;
        const nameM = line.match(/NAME="([^"]+)"/);
        const langM = line.match(/LANGUAGE="([^"]+)"/);
        tracks.push({
          url: resolveUrl(uriM[1], url),
          label: nameM ? nameM[1] : (langM ? langM[1] : "HLS Subtitles"),
          lang: langM ? langM[1] : "",
          format: "vtt",
          sourceType: "hls",
        });
      }
      if (tracks.length > 0) {
        post({ type: "MANIFEST_TRACKS", tracks });
      }
      return;
    }

    // 2. JSON manifests: Amazon Prime Video GetPlaybackResources & YouTube player response
    if (!trimmed.startsWith("{")) return;

    const looksPrime =
      lowerUrl.includes("getplaybackresources") ||
      lowerUrl.includes("getvodplaybackresources") ||
      lowerUrl.includes("catalogmetadata") ||
      lowerUrl.includes("getdetailwidgets") ||
      text.includes('"subtitleUrls"') ||
      text.includes('"timedTextUrls"') ||
      text.includes('"forcedNarratives"') ||
      text.includes('"catalogMetadata"') ||
      text.includes('"returnedTitleRendition"');
    const looksYouTube =
      lowerUrl.includes("/youtubei/v1/player") || text.includes('"captionTracks"');

    if (!looksPrime && !looksYouTube) return;

    try {
      const data = JSON.parse(text);
      if (looksPrime) {
        if (pv) pv.confirmPlaybackResponse(reqMeta, data, url);
        harvestPrimeEpisodes(data);
        scanPrimePageTemplates();
      }
      const tracks = [];
      let mediaMeta = null;
      let isNewPlayback = false;

      // Amazon Prime Video: subtitleUrls / timedTextUrls + catalogMetadata / returnedTitleRendition
      const subArrays = pv
        ? pv.extractSubtitleUrlsFromPayload(data)
        : [
            ...(Array.isArray(data.subtitleUrls) ? data.subtitleUrls : []),
            ...(Array.isArray(data.forcedNarratives) ? data.forcedNarratives : []),
          ];
      if (subArrays.length > 0) {
        isNewPlayback = true;
      }
      for (const item of subArrays) {
        if (!item || !item.url) continue;
        const displayName = item.displayName || item.languageCode || "Subtitles";
        const isForced = item.type === "ForcedNarrative" || item.isForced;
        tracks.push({
          url: item.url,
          label: isForced ? `${displayName} (Forced)` : displayName,
          lang: item.languageCode || "",
          format: (item.format || "ttml").toLowerCase(),
          sourceType: "primevideo",
        });
      }

      // Extract true episode ASIN / titleId from GetPlaybackResources URL or body
      let primeEpisodeId = "";
      try {
        const u = new URL(url, window.location.href);
        primeEpisodeId = u.searchParams.get("asin") || u.searchParams.get("titleId") || "";
      } catch (_) {}
      const rtr = data.returnedTitleRendition || {};
      if (!primeEpisodeId) {
        primeEpisodeId = rtr.asin || rtr.titleId || rtr.contentId || "";
      }

      const cm = data.catalogMetadata || data.catalogMetadataV2 || null;
      const cat = cm && cm.catalog ? cm.catalog : null;
      if (cat || primeEpisodeId) {
        const family = (cm && cm.family) || {};
        const ancestors = Array.isArray(family.tvAncestors) ? family.tvAncestors : [];
        const matchType = (a, patterns) => {
          const t = String(a?.catalog?.type || a?.catalog?.entityType || "").toUpperCase();
          return patterns.some((p) => t === p || t.includes(p));
        };
        const showObj = ancestors.find((a) => matchType(a, ["SHOW", "SERIES"]))?.catalog || null;
        const seasonObj = ancestors.find((a) => matchType(a, ["SEASON"]))?.catalog || null;

        const showTitle = showObj?.title || (cat && cat.showTitle) || (cat && cat.title) || "";
        const seasonNum =
          seasonObj?.seasonNumber ??
          cat?.seasonNumber ??
          (typeof seasonObj?.title === "string" ? (seasonObj.title.match(/(\d+)/) || [])[1] : null);
        const epNum = cat?.episodeNumber ?? cat?.number ?? null;
        const epTitle = cat?.title && cat.title !== showTitle ? cat.title : "";

        let epInfo = "";
        if (seasonNum != null && epNum != null) {
          const sStr = String(seasonNum).padStart(2, "0");
          const eStr = String(epNum).padStart(2, "0");
          epInfo = `S${sStr}E${eStr}${epTitle ? " - " + epTitle : ""}`;
        } else if (epNum != null) {
          const eStr = String(epNum).padStart(2, "0");
          epInfo = `E${eStr}${epTitle ? " - " + epTitle : ""}`;
        } else if (epTitle) {
          epInfo = epTitle;
        }

        const resolvedId = (cat && cat.id) || primeEpisodeId || "";
        const cachedEp = resolvedId && pv ? pv.lookupEpisode(resolvedId) : null;
        mediaMeta = {
          title: showTitle || (cachedEp && cachedEp.title) || (cat && cat.title) || "",
          episodeInfo: epInfo || (cachedEp && cachedEp.episodeInfo) || "",
          mediaId: resolvedId,
          platform: "primevideo",
        };
      }

      // YouTube: captionTracks
      const ytTracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(ytTracks)) {
        for (const t of ytTracks) {
          if (!t || !t.baseUrl) continue;
          const label =
            t.name?.simpleText ||
            (Array.isArray(t.name?.runs) ? t.name.runs.map((r) => r.text).join("") : "") ||
            t.languageCode ||
            "YouTube Subtitles";
          const json3Url = t.baseUrl.includes("fmt=") ? t.baseUrl : `${t.baseUrl}&fmt=json3`;
          tracks.push({
            url: json3Url,
            label,
            lang: t.languageCode || "",
            format: "json3",
            sourceType: "youtube",
          });
        }
        if (data.videoDetails) {
          mediaMeta = {
            title: data.videoDetails.title || "",
            episodeInfo: data.videoDetails.author || "",
            mediaId: data.videoDetails.videoId || "",
            platform: "youtube",
          };
        }
      }

      if (tracks.length > 0 || mediaMeta) {
        post({ type: "MANIFEST_TRACKS", tracks, mediaMeta, isNewPlayback });
      }
    } catch (_) {
      // Non-JSON or malformed response — ignore silently
    }
  }

  function inspectTextResponse(text, url, contentType, reqMeta = null) {
    if (!text) return;
    const fmt = detectSubtitleBodyFormat(text, url, contentType);
    if (fmt) {
      const lang = guessLangFromUrl(url);
      post({
        type: "SUBTITLE_CAPTURED",
        url: url || "",
        format: fmt,
        lang,
        content: text,
      });
      return;
    }
    inspectManifestBody(text, url, reqMeta);
  }

  // --- Hook window.fetch ---
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (...args) {
      const req = args[0];
      const init = args[1] || {};
      const reqUrl = typeof req === "string" ? req : (req && req.url) || "";
      let reqMeta = null;
      if (pv) {
        const method = init.method || (req && req.method) || "GET";
        const headers = init.headers || (req && req.headers) || null;
        const body = init.body !== undefined ? init.body : null;
        reqMeta = pv.capturePlaybackRequest(reqUrl, method, headers, body);
      }
      const promise = origFetch.apply(this, args);
      promise
        .then((response) => {
          try {
            if (!response || !response.ok) return;
            const ct = (response.headers && response.headers.get("content-type")) || "";
            const finalUrl = response.url || reqUrl;
            const interestingCt =
              ct.includes("vtt") ||
              ct.includes("ttml") ||
              ct.includes("xml") ||
              ct.includes("subrip") ||
              ct.includes("mpegurl") ||
              (ct.includes("json") && looksLikeSubtitleUrl(finalUrl)) ||
              (ct.includes("text/plain") && looksLikeSubtitleUrl(finalUrl)) ||
              (ct.includes("octet-stream") && looksLikeSubtitleUrl(finalUrl));

            if (!interestingCt && !looksLikeSubtitleUrl(finalUrl)) return;

            response
              .clone()
              .text()
              .then((text) => inspectTextResponse(text, finalUrl, ct, reqMeta))
              .catch(() => {});
          } catch (_) {
            // never disrupt page
          }
        })
        .catch(() => {});
      return promise;
    };
  }

  // --- Hook XMLHttpRequest ---
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__dsMethod = method || "GET";
    this.__dsUrl = typeof url === "string" ? url : String(url || "");
    this.__dsHeaders = {};
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__dsHeaders) this.__dsHeaders[name] = value;
    return origSetHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (pv && this.__dsUrl) {
      this.__dsReqMeta = pv.capturePlaybackRequest(this.__dsUrl, this.__dsMethod, this.__dsHeaders, args[0]);
    }
    this.addEventListener("load", function () {
      try {
        if (this.status < 200 || this.status >= 300) return;
        const finalUrl = this.responseURL || this.__dsUrl || "";
        const ct = this.getResponseHeader("content-type") || "";
        const interestingCt =
          ct.includes("vtt") ||
          ct.includes("ttml") ||
          ct.includes("xml") ||
          ct.includes("subrip") ||
          ct.includes("mpegurl") ||
          (ct.includes("json") && looksLikeSubtitleUrl(finalUrl));

        if (!interestingCt && !looksLikeSubtitleUrl(finalUrl)) return;

        if (this.responseType === "" || this.responseType === "text") {
          inspectTextResponse(this.responseText, finalUrl, ct, this.__dsReqMeta || null);
        } else if (this.responseType === "arraybuffer" && this.response) {
          if (this.response.byteLength <= MAX_TEXT_BYTES) {
            const text = new TextDecoder("utf-8").decode(this.response);
            inspectTextResponse(text, finalUrl, ct, this.__dsReqMeta || null);
          }
        } else if (this.responseType === "json" && this.response) {
          inspectManifestBody(JSON.stringify(this.response), finalUrl, this.__dsReqMeta || null);
        }
      } catch (_) {
        // never disrupt page
      }
    });
    return origSend.apply(this, args);
  };

  // --- Also inspect YouTube's initial player response if present on page load ---
  function checkYouTubeInitial() {
    try {
      const pr = window.ytInitialPlayerResponse;
      if (pr && pr.captions) {
        inspectManifestBody(JSON.stringify(pr), window.location.href);
      }
    } catch (_) {}
  }
  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        checkYouTubeInitial();
        scanPrimePageTemplates();
      },
      { once: true }
    );
  } else {
    setTimeout(() => {
      checkYouTubeInitial();
      scanPrimePageTemplates();
    }, 300);
  }

  // --- Handle on-demand URL & Prime Video season requests from content.js ---
  window.addEventListener("message", async (event) => {
    if (event.source !== window || !event.data || event.data.source !== CONTENT_TAG) return;
    const msg = event.data;

    if (msg.type === "GET_PRIME_SEASON") {
      const state = pv ? pv.getSeasonState() : { platform: "other", episodes: [], hasPlaybackTemplate: false };
      post({ type: "PRIME_SEASON_RESULT", requestId: msg.requestId, ok: true, state });
      return;
    }

    if (msg.type === "FETCH_PRIME_EPISODE_SUBTITLE") {
      try {
        if (!pv) throw new Error("Prime Video enhancement module not active.");
        const result = await pv.fetchEpisodeSubtitle(origFetch, msg.mediaId, msg.preferredLang || "en");
        post({ type: "PRIME_EPISODE_SUBTITLE_RESULT", requestId: msg.requestId, ...result });
      } catch (err) {
        post({
          type: "PRIME_EPISODE_SUBTITLE_RESULT",
          requestId: msg.requestId,
          ok: false,
          mediaId: msg.mediaId,
          error: String(err && err.message ? err.message : err),
        });
      }
      return;
    }

    if (msg.type !== "FETCH_TRACK_URL") return;

    const { requestId, url } = event.data;
    try {
      const resp = await origFetch.call(window, url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      let text = await resp.text();
      let format = detectSubtitleBodyFormat(text, url, resp.headers.get("content-type") || "");

      // If this was an HLS media playlist (.m3u8) pointing to .vtt segments, fetch & merge segments!
      if (!format && text.trimStart().startsWith("#EXTM3U")) {
        const segUrls = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#"))
          .map((l) => resolveUrl(l, url));

        const parts = ["WEBVTT\n"];
        for (const segUrl of segUrls.slice(0, 600)) {
          const sResp = await origFetch.call(window, segUrl);
          if (!sResp.ok) continue;
          const sText = await sResp.text();
          // Strip duplicate WEBVTT headers from segments
          parts.push(sText.replace(/^\uFEFF?WEBVTT[^\n]*\n+/i, ""));
        }
        text = parts.join("\n\n");
        format = "vtt";
      }

      post({
        type: "FETCH_TRACK_RESULT",
        requestId,
        ok: true,
        content: text,
        format: format || "vtt",
      });
    } catch (err) {
      post({
        type: "FETCH_TRACK_RESULT",
        requestId,
        ok: false,
        error: String(err && err.message ? err.message : err),
      });
    }
  });
})();
