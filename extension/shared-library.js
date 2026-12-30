/**
 * Dynamic Subtitles — shared transcripts library.
 *
 * Reads ready-made subtitles straight from the public GitHub repository, so they
 * work without the local Python bridge.
 */

const SHARED_RAW_BASE =
  "https://raw.githubusercontent.com/Tybonsai/dynamic-subtitles-transcripts/main/";
const SHARED_CATALOG_TTL_MS = 5 * 60 * 1000;

let sharedCatalogCache = null; // { at, entries }

async function fetchSharedText(relPath) {
  const url = SHARED_RAW_BASE + relPath.split("/").map(encodeURIComponent).join("/");
  const resp = await fetch(url, { credentials: "omit" });
  if (!resp.ok) throw new Error(`Shared library HTTP ${resp.status}`);
  return resp.text();
}

async function getSharedEntries() {
  if (sharedCatalogCache && Date.now() - sharedCatalogCache.at < SHARED_CATALOG_TTL_MS) {
    return sharedCatalogCache.entries;
  }
  const data = JSON.parse(await fetchSharedText("catalog.json"));
  const entries = Array.isArray(data.entries) ? data.entries : [];
  sharedCatalogCache = { at: Date.now(), entries };
  return entries;
}

async function getSharedEntry(entryId) {
  const entry = (await getSharedEntries()).find((e) => e.id === entryId);
  if (!entry) throw new Error("Subtitles not found in the shared library.");
  return entry;
}

function parseVttTime(value) {
  const parts = value.replace(",", ".").split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function parseVttCues(content) {
  const cues = [];
  const blocks = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    if (/^\s*(WEBVTT|NOTE|STYLE|REGION)/.test(block)) continue;
    const lines = block.split("\n");
    const arrowIdx = lines.findIndex((ln) => ln.includes("-->"));
    if (arrowIdx === -1) continue;
    const m = lines[arrowIdx].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    const text = lines.slice(arrowIdx + 1).join("\n").trim();
    if (!m || !text) continue;
    cues.push({
      id: cues.length,
      start: parseVttTime(m[1]),
      end: parseVttTime(m[2]),
      text,
      translated: true,
    });
  }
  return cues;
}

async function loadSharedCues(entryId) {
  const entry = await getSharedEntry(entryId);
  const cues = parseVttCues(await fetchSharedText(entry.vtt_path));
  if (cues.length === 0) throw new Error("The shared subtitle file has no cues.");
  return { entry, cues };
}

async function loadSharedSrt(entryId) {
  const entry = await getSharedEntry(entryId);
  return {
    filename: entry.srt_path.split("/").pop(),
    content: await fetchSharedText(entry.srt_path),
  };
}
