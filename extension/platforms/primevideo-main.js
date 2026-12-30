/**
 * Dynamic Subtitles — Bespoke Amazon Prime Video Enhancement (MAIN world).
 *
 * Capabilities:
 *  1. Harvests the full episode list (GTI/ASIN, episode number, season, title) for the current
 *     Prime Video season from hydrated page templates, detail API payloads, and the DOM.
 *  2. Passively captures Prime Video's own GetPlaybackResources request template (regional endpoint,
 *     device/marketplace params, method, headers) so we can fetch subtitle tracks for any episode
 *     in the season using the user's active Prime Video session — without interrupting playback.
 *  3. Picks the best source subtitle track (excluding forced narratives) and downloads its TTML2/VTT.
 */
(() => {
  if (window.__DS_PRIMEVIDEO__) return;

  const host = window.location.hostname.toLowerCase();
  const isPrimeHost = host.includes("amazon.") || host.includes("primevideo.");
  const TPL_STORAGE_KEY = "__ds_pv_playback_tpl_v2";

  const FORBIDDEN_HEADERS = new Set([
    "host",
    "origin",
    "referer",
    "cookie",
    "content-length",
    "user-agent",
    "connection",
    "accept-encoding",
    "dnt",
  ]);

  // mediaId (amzn1.dv.gti.* or ASIN) -> episode descriptor
  const episodeMap = new Map();
  // mediaId -> verified subtitleUrls array already observed from Prime Video
  const subtitleUrlsByMediaId = new Map();
  let detectedShowTitle = "";
  let detectedSeasonNumber = null;
  let playbackTemplate = loadSavedTemplate();

  function loadSavedTemplate() {
    try {
      const raw = sessionStorage.getItem(TPL_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.url && Date.now() - (parsed.capturedAt || 0) < 6 * 3600 * 1000) {
        return parsed;
      }
    } catch (_) {}
    return null;
  }

  function saveTemplate(tpl) {
    playbackTemplate = tpl;
    try {
      sessionStorage.setItem(TPL_STORAGE_KEY, JSON.stringify(tpl));
    } catch (_) {}
  }

  function sanitizeHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders) return out;
    const add = (k, v) => {
      const lk = String(k || "").toLowerCase();
      if (!lk || FORBIDDEN_HEADERS.has(lk) || lk.startsWith("sec-") || lk.startsWith("proxy-")) return;
      out[k] = String(v);
    };
    try {
      if (typeof Headers !== "undefined" && rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => add(k, v));
      } else if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
          if (Array.isArray(pair) && pair.length >= 2) add(pair[0], pair[1]);
        }
      } else if (typeof rawHeaders === "object") {
        for (const [k, v] of Object.entries(rawHeaders)) add(k, v);
      }
    } catch (_) {}
    return out;
  }

  function buildRequestMeta(url, method, headers, body) {
    if (!isPrimeHost || !url) return null;
    const lower = String(url).toLowerCase();
    if (!lower.includes("getplaybackresources") && !lower.includes("getvodplaybackresources")) return null;
    try {
      const u = new URL(url, window.location.href);
      const capturedAsin = u.searchParams.get("asin") || u.searchParams.get("titleId") || "";
      let bodyStr = null;
      if (typeof body === "string") {
        bodyStr = body;
      } else if (body instanceof URLSearchParams) {
        bodyStr = body.toString();
      }
      const desired = u.searchParams.get("desiredResources") || "";
      const desiredLower = desired.toLowerCase();
      const materialType = (u.searchParams.get("videoMaterialType") || "").toLowerCase();
      return {
        url: u.href,
        method: (method || "GET").toUpperCase(),
        headers: sanitizeHeaders(headers),
        body: bodyStr,
        capturedAsin,
        hasSubtitleResource: desiredLower.includes("subtitleurls") || desiredLower.includes("timedtexturls"),
        isTrailer: materialType === "trailer" || materialType === "preview",
        verified: false,
        capturedAt: Date.now(),
      };
    } catch (_) {
      return null;
    }
  }

  function capturePlaybackRequest(url, method, headers, body) {
    const meta = buildRequestMeta(url, method, headers, body);
    if (!meta) return null;

    // Never let a follow-up non-subtitle request (e.g. TransitionTimecodes / PlaybackSettings / Trailer)
    // overwrite an existing verified or SubtitleUrls-capable template!
    const shouldSave =
      !playbackTemplate ||
      (!playbackTemplate.verified && meta.hasSubtitleResource && !meta.isTrailer);

    if (shouldSave && !meta.isTrailer) {
      saveTemplate(meta);
    }
    return meta;
  }

  function confirmPlaybackResponse(reqMeta, responseData, fallbackUrl) {
    if (!isPrimeHost || !responseData || typeof responseData !== "object") return;
    const subUrls = extractSubtitleUrlsFromPayload(responseData);
    if (subUrls.length === 0) return;

    // Cache verified subtitleUrls for this episode so we don't even need to re-query it
    let epId = (reqMeta && reqMeta.capturedAsin) || "";
    if (!epId && fallbackUrl) {
      try {
        const u = new URL(fallbackUrl, window.location.href);
        epId = u.searchParams.get("asin") || u.searchParams.get("titleId") || "";
      } catch (_) {}
    }
    if (!epId) {
      epId =
        responseData.catalogMetadata?.catalog?.id ||
        responseData.returnedTitleRendition?.asin ||
        responseData.returnedTitleRendition?.titleId ||
        "";
    }
    if (epId) {
      subtitleUrlsByMediaId.set(epId, subUrls);
    }

    // Lock in this exact request as our verified subtitle-producing template!
    if (reqMeta && !reqMeta.isTrailer) {
      saveTemplate({ ...reqMeta, verified: true, hasSubtitleResource: true, capturedAt: Date.now() });
    }
  }

  function formatEpisodeInfo(seasonNum, epNum, epTitle, showTitle) {
    const cleanEp = (epTitle || "").trim();
    const cleanShow = (showTitle || "").trim();
    const titleSuffix = cleanEp && cleanEp.toLowerCase() !== cleanShow.toLowerCase() ? ` - ${cleanEp}` : "";
    if (seasonNum != null && epNum != null) {
      return `S${String(seasonNum).padStart(2, "0")}E${String(epNum).padStart(2, "0")}${titleSuffix}`;
    }
    if (epNum != null) {
      return `E${String(epNum).padStart(2, "0")}${titleSuffix}`;
    }
    return cleanEp && cleanEp.toLowerCase() !== cleanShow.toLowerCase() ? cleanEp : "";
  }

  function detectShowAndSeasonFromDom() {
    if (!isPrimeHost) return;
    try {
      const h1 =
        document.querySelector('[data-automation-id="title"]')?.textContent?.trim() ||
        document.querySelector('h1[data-testid="title"]')?.textContent?.trim() ||
        document.querySelector(".atvwebplayersdk-title-text")?.textContent?.trim() ||
        "";
      if (h1) detectedShowTitle = h1;

      const seasonLabel =
        document.querySelector('[data-testid="season-selector"]')?.textContent ||
        document.querySelector('label[for="av-droplist-av-atf-season-selector"]')?.textContent ||
        document.querySelector('[class*="season-selector"]')?.textContent ||
        "";
      const sm = seasonLabel.match(/Season\s+(\d+)/i);
      if (sm) detectedSeasonNumber = parseInt(sm[1], 10);
    } catch (_) {}
  }

  function upsertEpisode({
    mediaId,
    title,
    episodeNumber,
    seasonNumber,
    episodeTitle,
    fromCurrentSeason = false,
  }) {
    if (!mediaId || typeof mediaId !== "string") return;
    const cleanId = mediaId.trim();
    if (!cleanId) return;

    const epNum = episodeNumber != null && !Number.isNaN(Number(episodeNumber)) ? parseInt(episodeNumber, 10) : null;
    const sNum =
      seasonNumber != null && !Number.isNaN(Number(seasonNumber))
        ? parseInt(seasonNumber, 10)
        : null;

    const prev = episodeMap.get(cleanId);
    const mergedShow = title || (prev && prev.title) || detectedShowTitle || "";
    const mergedSeason = sNum ?? (prev && prev.seasonNumber) ?? null;
    const mergedEpNum = epNum ?? (prev && prev.episodeNumber) ?? null;
    const mergedEpTitle = episodeTitle || (prev && prev.episodeTitle) || "";
    const epInfo = formatEpisodeInfo(mergedSeason, mergedEpNum, mergedEpTitle, mergedShow);

    if (!epInfo && mergedEpNum == null) return;

    episodeMap.set(cleanId, {
      mediaId: cleanId,
      title: mergedShow,
      seasonNumber: mergedSeason,
      episodeNumber: mergedEpNum,
      episodeTitle: mergedEpTitle,
      episodeInfo: epInfo || (prev && prev.episodeInfo) || "",
      fromCurrentSeason: Boolean(fromCurrentSeason || (prev && prev.fromCurrentSeason)),
    });
  }

  function isExcludedEntity(obj) {
    const et = String(obj.entityType || obj.titleType || obj.type || "").toUpperCase();
    if (!et) return false;
    return (
      et.includes("TRAILER") ||
      et.includes("BONUS") ||
      et.includes("CLIP") ||
      et === "MOVIE" ||
      et === "SERIES" ||
      et === "SHOW" ||
      et === "SEASON"
    );
  }

  function harvestEpisodesFromObject(rootObj, depth = 0, inheritedShow = "", inheritedSeason = null, inEpisodesList = false) {
    if (!isPrimeHost || !rootObj || typeof rootObj !== "object" || depth > 10) return;
    if (Array.isArray(rootObj)) {
      for (let i = 0; i < Math.min(rootObj.length, 150); i++) {
        harvestEpisodesFromObject(rootObj[i], depth + 1, inheritedShow, inheritedSeason, inEpisodesList);
      }
      return;
    }

    const showTitle =
      (typeof rootObj.parentTitle === "string" && rootObj.parentTitle.trim()) ||
      (typeof rootObj.showTitle === "string" && rootObj.showTitle.trim()) ||
      (typeof rootObj.seriesTitle === "string" && rootObj.seriesTitle.trim()) ||
      inheritedShow;
    const seasonNum =
      rootObj.seasonNumber != null && !Number.isNaN(Number(rootObj.seasonNumber))
        ? parseInt(rootObj.seasonNumber, 10)
        : inheritedSeason;

    const candidateId =
      (typeof rootObj.gti === "string" && rootObj.gti) ||
      (typeof rootObj.titleId === "string" && rootObj.titleId) ||
      (typeof rootObj.catalogId === "string" && rootObj.catalogId) ||
      (typeof rootObj.id === "string" && /^amzn1\.dv\.gti\./i.test(rootObj.id) ? rootObj.id : "") ||
      "";
    const epNum = rootObj.episodeNumber ?? rootObj.number ?? null;
    const epTitle =
      (typeof rootObj.title === "string" && rootObj.title.trim()) ||
      (typeof rootObj.displayTitle === "string" && rootObj.displayTitle.trim()) ||
      "";

    if (candidateId && !isExcludedEntity(rootObj) && (epNum != null || inEpisodesList)) {
      const parsedEp = epNum != null ? parseInt(epNum, 10) : null;
      if (parsedEp == null || parsedEp > 0) {
        upsertEpisode({
          mediaId: candidateId,
          title: showTitle,
          episodeNumber: parsedEp,
          seasonNumber: seasonNum,
          episodeTitle: epTitle,
          fromCurrentSeason: inEpisodesList,
        });
      }
    }

    let count = 0;
    for (const key of Object.keys(rootObj)) {
      if (++count > 55) break;
      const val = rootObj[key];
      if (!val || typeof val !== "object") continue;
      const lk = key.toLowerCase();
      // Skip related/recommended carousels so other shows never pollute this season's episode list
      if (
        lk.includes("related") ||
        lk.includes("recommend") ||
        lk.includes("morelike") ||
        lk.includes("alsowatched") ||
        lk.includes("similar") ||
        lk.includes("trailer") ||
        lk.includes("bonus")
      ) {
        continue;
      }
      const nextInEpisodes = inEpisodesList || lk === "episodes" || lk === "episodelist" || lk === "episodecards";
      harvestEpisodesFromObject(val, depth + 1, showTitle, seasonNum, nextInEpisodes);
    }
  }

  function scanDomEpisodeCards() {
    if (!isPrimeHost) return;
    detectShowAndSeasonFromDom();
    try {
      const cards = document.querySelectorAll(
        'li[id^="av-ep-episodes-"], [data-testid="episode-card"], [data-automation-id^="ep-"], [id^="ep-"]'
      );
      for (const card of cards) {
        // Find GTI/titleId from data attributes or play links inside the card
        let gti =
          card.getAttribute("data-title-id") ||
          card.querySelector("[data-title-id]")?.getAttribute("data-title-id") ||
          "";
        if (!gti) {
          const link = card.querySelector('a[href*="gti="], a[href*="amzn1.dv.gti."]');
          if (link) {
            const href = link.getAttribute("href") || "";
            const m = href.match(/(amzn1\.dv\.gti\.[a-f0-9-]+)/i);
            if (m) gti = m[1];
          }
        }
        if (!gti) continue;

        const heading =
          card.querySelector('h3, h4, [data-testid="episode-title"], [class*="episode-title"], [data-automation-id*="title"]')
            ?.textContent?.replace(/\s+/g, " ")?.trim() || "";
        let sNum = detectedSeasonNumber;
        let epNum = null;
        let epTitle = heading;

        const mSE = heading.match(/^(?:S|Season\s*)(\d+)\s*[,:.\-\s]*E(?:p\.?|pisode)?\s*(\d+)\s*[:.\-\s]*(.*)$/i);
        const mE = !mSE && heading.match(/^(?:E(?:p\.?|pisode)?\s*)?(\d+)\s*[:.\-\s]+(.+)$/i);
        if (mSE) {
          sNum = parseInt(mSE[1], 10);
          epNum = parseInt(mSE[2], 10);
          epTitle = (mSE[3] || "").trim();
        } else if (mE) {
          epNum = parseInt(mE[1], 10);
          epTitle = (mE[2] || "").trim();
        }

        upsertEpisode({
          mediaId: gti,
          title: detectedShowTitle,
          episodeNumber: epNum,
          seasonNumber: sNum,
          episodeTitle: epTitle,
          fromCurrentSeason: true,
        });
      }
    } catch (_) {}
  }

  function scanPageTemplates() {
    if (!isPrimeHost) return;
    detectShowAndSeasonFromDom();
    try {
      const scripts = document.querySelectorAll('script[type="text/template"], script[type="application/json"]');
      for (const s of scripts) {
        const txt = s.textContent || "";
        if (!txt || txt.length > 5_000_000) continue;
        if (!txt.includes("episodeNumber") && !txt.includes("amzn1.dv.gti.")) continue;
        try {
          harvestEpisodesFromObject(JSON.parse(txt));
        } catch (_) {}
      }
    } catch (_) {}
    scanDomEpisodeCards();
  }

  function lookupEpisode(mediaId) {
    if (!mediaId) return null;
    if (episodeMap.size === 0) scanPageTemplates();
    return episodeMap.get(mediaId) || null;
  }

  function getSeasonState() {
    if (!isPrimeHost) {
      return { platform: "other", episodes: [], hasPlaybackTemplate: false };
    }
    scanPageTemplates();

    let all = Array.from(episodeMap.values()).filter((ep) => ep.episodeNumber != null && ep.episodeNumber > 0);

    // Prefer episodes explicitly tied to the current season / show title
    const currentSeasonMarked = all.filter((ep) => ep.fromCurrentSeason);
    if (currentSeasonMarked.length > 0) {
      all = currentSeasonMarked;
    } else if (detectedShowTitle) {
      const normShow = detectedShowTitle.toLowerCase();
      const matchingShow = all.filter((ep) => !ep.title || ep.title.toLowerCase() === normShow);
      if (matchingShow.length > 0) all = matchingShow;
    }

    // If a season number is detected in DOM and multiple seasons exist in cache, filter to active season
    if (detectedSeasonNumber != null) {
      const sameSeason = all.filter((ep) => ep.seasonNumber == null || ep.seasonNumber === detectedSeasonNumber);
      if (sameSeason.length > 0) all = sameSeason;
    }

    // Fill missing showTitle / seasonNumber consistently & sort cleanly
    const episodes = all
      .map((ep) => {
        const title = ep.title || detectedShowTitle || document.title.replace(/^Watch\s+/i, "").replace(/\s*\|\s*Prime Video.*$/i, "").trim();
        const seasonNum = ep.seasonNumber ?? detectedSeasonNumber;
        return {
          mediaId: ep.mediaId,
          title,
          seasonNumber: seasonNum,
          episodeNumber: ep.episodeNumber,
          episodeTitle: ep.episodeTitle,
          episodeInfo: formatEpisodeInfo(seasonNum, ep.episodeNumber, ep.episodeTitle, title),
        };
      })
      .sort((a, b) => (a.seasonNumber || 0) - (b.seasonNumber || 0) || (a.episodeNumber || 0) - (b.episodeNumber || 0));

    // Deduplicate any duplicate episode numbers (preferring entries with richer episodeTitle)
    const deduped = [];
    const seenIds = new Set();
    for (const ep of episodes) {
      if (seenIds.has(ep.mediaId)) continue;
      seenIds.add(ep.mediaId);
      deduped.push(ep);
    }

    const showTitle =
      detectedShowTitle ||
      (deduped[0] && deduped[0].title) ||
      document.title.replace(/^Watch\s+/i, "").replace(/\s*\|\s*Prime Video.*$/i, "").trim();

    return {
      platform: "primevideo",
      showTitle,
      seasonNumber: detectedSeasonNumber ?? (deduped[0] ? deduped[0].seasonNumber : null),
      hasPlaybackTemplate: Boolean(playbackTemplate),
      episodes: deduped,
    };
  }

  function buildEpisodePlaybackRequest(targetMediaId, forceSubtitleResources = false) {
    if (!playbackTemplate || !playbackTemplate.url) {
      throw new Error(
        "Prime Video playback session not initialized on this tab yet. Start playing any episode for 1 second, then try again."
      );
    }
    const u = new URL(playbackTemplate.url);
    const oldAsin = playbackTemplate.capturedAsin || u.searchParams.get("asin") || u.searchParams.get("titleId") || "";

    if (u.searchParams.has("asin")) u.searchParams.set("asin", targetMediaId);
    if (u.searchParams.has("titleId")) u.searchParams.set("titleId", targetMediaId);
    if (u.searchParams.has("gti")) u.searchParams.set("gti", targetMediaId);
    if (!u.searchParams.has("asin") && !u.searchParams.has("titleId")) {
      u.searchParams.set("asin", targetMediaId);
    }

    // Always ensure desiredResources requests TimedTextUrls / SubtitleUrls and material type is Feature
    const curDesired = u.searchParams.get("desiredResources") || "";
    const curLower = curDesired.toLowerCase();
    if (forceSubtitleResources) {
      u.searchParams.set("desiredResources", "TimedTextUrls,SubtitleUrls,ForcedNarratives,CatalogMetadata");
      u.searchParams.set("videoMaterialType", "Feature");
    } else if (!curLower.includes("subtitleurls") && !curLower.includes("timedtexturls")) {
      const merged = curDesired
        ? `${curDesired},TimedTextUrls,SubtitleUrls,ForcedNarratives,CatalogMetadata`
        : "TimedTextUrls,SubtitleUrls,ForcedNarratives,CatalogMetadata";
      u.searchParams.set("desiredResources", merged);
    }
    if ((u.searchParams.get("videoMaterialType") || "").toLowerCase() === "trailer") {
      u.searchParams.set("videoMaterialType", "Feature");
    }

    let body = playbackTemplate.body;
    if (typeof body === "string" && oldAsin && body.includes(oldAsin)) {
      body = body.split(oldAsin).join(targetMediaId);
    }

    return {
      url: u.href,
      method: playbackTemplate.method || "GET",
      headers: playbackTemplate.headers || {},
      body: playbackTemplate.method === "GET" || playbackTemplate.method === "HEAD" ? undefined : body,
    };
  }

  function pickBestSubtitleTrack(subtitleUrls, preferredLang = "en") {
    const list = (Array.isArray(subtitleUrls) ? subtitleUrls : []).filter((s) => s && s.url);
    if (list.length === 0) return null;

    const regular = list.filter((s) => s.type !== "ForcedNarrative" && !s.isForced);
    const pool = regular.length > 0 ? regular : list;

    const pref = (preferredLang || "en").toLowerCase().trim();
    const prefBase = pref.split("-")[0];

    const score = (track) => {
      const lc = String(track.languageCode || "").toLowerCase();
      const base = lc.split("-")[0];
      const name = String(track.displayName || "").toLowerCase();
      const fmt = String(track.format || "").toLowerCase();
      let pts = 0;
      if (lc === pref) pts += 100;
      else if (base === prefBase) pts += 80;
      else if (base === "en") pts += 40;
      // Prefer standard dialogue slightly over SDH/CC if both exist, or accept CC readily
      if (!name.includes("cc") && !name.includes("sdh") && track.type !== "Subtitle") pts += 3;
      if (fmt.includes("ttml") || fmt.includes("dfxp")) pts += 5;
      else if (fmt.includes("vtt")) pts += 4;
      return pts;
    };

    return pool.slice().sort((a, b) => score(b) - score(a))[0];
  }

  function collectTrackObjects(node, out, seenUrls, forcedHint = false, depth = 0) {
    if (!node || typeof node !== "object" || depth > 7) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        collectTrackObjects(item, out, seenUrls, forcedHint, depth + 1);
      }
      return;
    }
    const trackUrl = typeof node.url === "string" ? node.url : typeof node.uri === "string" ? node.uri : "";
    if (trackUrl && /^https?:\/\//i.test(trackUrl)) {
      const looksSubtitleObj =
        node.languageCode !== undefined ||
        node.language !== undefined ||
        node.locale !== undefined ||
        node.displayName !== undefined ||
        node.timedTextTrackId !== undefined ||
        node.trackGroupId !== undefined ||
        /\.(ttml2?|dfxp|vtt|srt|xml)(\?|$)/i.test(trackUrl);
      if (looksSubtitleObj && !seenUrls.has(trackUrl)) {
        seenUrls.add(trackUrl);
        out.push({
          ...node,
          url: trackUrl,
          languageCode: node.languageCode || node.language || node.locale || "",
          displayName: node.displayName || node.name || node.languageCode || node.language || "Subtitles",
          isForced: Boolean(
            forcedHint ||
              node.isForced ||
              String(node.type || "").toLowerCase().includes("forced") ||
              String(node.subtype || "").toLowerCase().includes("forced")
          ),
        });
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (!v || typeof v !== "object") continue;
      const lk = k.toLowerCase();
      const nextForced = forcedHint || lk.includes("forced");
      collectTrackObjects(v, out, seenUrls, nextForced, depth + 1);
    }
  }

  function extractSubtitleUrlsFromPayload(prData) {
    if (!prData || typeof prData !== "object") return [];
    const collected = [];
    const seenUrls = new Set();

    // Check all known Prime Video containers (v1 subtitleUrls, v2 timedTextUrls.result.*, playbackUrls, etc.)
    const containers = [
      [prData.subtitleUrls, false],
      [prData.timedTextUrls?.result?.subtitleUrls, false],
      [prData.timedTextUrls?.subtitleUrls, false],
      [prData.timedTextUrls, false],
      [prData.playbackUrls?.subtitleUrls, false],
      [prData.forcedNarratives, true],
      [prData.timedTextUrls?.result?.forcedNarrativeUrls, true],
      [prData.timedTextUrls?.result?.forcedNarratives, true],
    ];
    for (const [src, isForced] of containers) {
      if (src) collectTrackObjects(src, collected, seenUrls, isForced, 0);
    }
    return collected;
  }

  async function fetchEpisodeSubtitle(origFetch, mediaId, preferredLang = "en") {
    // 1. Use already-intercepted verified subtitleUrls if we already captured this episode on the page
    let subUrls = subtitleUrlsByMediaId.get(mediaId) || [];
    let lastPrData = null;

    if (subUrls.length === 0) {
      for (const forceDesired of [false, true]) {
        const req = buildEpisodePlaybackRequest(mediaId, forceDesired);
        const prResp = await origFetch.call(window, req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          credentials: "include",
        });
        if (!prResp.ok) {
          throw new Error(`Prime Video playback API returned HTTP ${prResp.status} for ${mediaId}`);
        }
        const prData = await prResp.json();
        lastPrData = prData;
        harvestEpisodesFromObject(prData);

        subUrls = extractSubtitleUrlsFromPayload(prData);
        if (subUrls.length > 0) {
          subtitleUrlsByMediaId.set(mediaId, subUrls);
          break;
        }
      }
    }

    const chosen = pickBestSubtitleTrack(subUrls, preferredLang);
    if (!chosen) {
      const apiErr = lastPrData?.error?.errorCode || lastPrData?.error?.message || "";
      const ttKeys =
        lastPrData?.timedTextUrls && typeof lastPrData.timedTextUrls === "object"
          ? `timedTextUrls keys: [${Object.keys(lastPrData.timedTextUrls).slice(0, 6).join(",")}]`
          : "";
      const keys = lastPrData ? Object.keys(lastPrData).slice(0, 8).join(",") : "none";
      const detail = apiErr ? `API error: ${apiErr}` : ttKeys || `response keys: [${keys}]`;
      throw new Error(`No source subtitles returned for ${mediaId} (${detail}).`);
    }

    const subResp = await origFetch.call(window, chosen.url);
    if (!subResp.ok) {
      throw new Error(`Subtitle download failed (HTTP ${subResp.status})`);
    }
    const content = await subResp.text();
    const rawFmt = String(chosen.format || "").toLowerCase();
    const format = rawFmt.includes("vtt") ? "vtt" : rawFmt.includes("srt") ? "srt" : "ttml";

    return {
      ok: true,
      mediaId,
      content,
      format,
      sourceLang: chosen.languageCode || preferredLang || "en",
      trackLabel: chosen.displayName || chosen.languageCode || "Subtitles",
    };
  }

  window.__DS_PRIMEVIDEO__ = {
    isPrimeHost,
    capturePlaybackRequest,
    confirmPlaybackResponse,
    extractSubtitleUrlsFromPayload,
    harvestEpisodesFromObject,
    scanPageTemplates,
    lookupEpisode,
    getSeasonState,
    fetchEpisodeSubtitle,
  };
})();
