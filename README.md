# Dynamic Subtitles

A Substital-style Chrome extension + local Python bridge that:
- **Detects videos and associated subtitles** on Amazon Prime Video, Netflix, YouTube, and any HTML5 `<video>` site (intercepting TTML2/DFXP, WebVTT, SRT, YouTube JSON3, HLS manifests, and `<track>` elements).
- **Automates high-quality subtitle translation using your Antigravity subscription** (`agy` CLI) with a customizable prompt (`prompts/subtitle_translate.md`) and strict JSON schema so timestamps remain **100% frame-accurate**.
- **Streams Chunk 1 live to your video** so you can start watching within seconds while the rest of the episode finishes translating in the background.
- **Builds a permanent, git-backed Repository of Translations** (`translations/` + `catalog.json`) so any episode you translate loads instantaneously next time with **zero playback performance hit**.

---

## Quick Setup (5 Minutes)

### 1. Install & sign in to the Antigravity CLI (`agy`)
Open **PowerShell** and run:

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

Restart your terminal, verify `agy --version`, and run `agy` once to sign in with your Google/Antigravity account.

*(Optional: even before installing `agy`, you can click **Save Source** in the extension to capture an episode's subtitles into `sources/`, then ask Antigravity directly inside this repo: `"translate the latest captured episode to Greek"`!)*

### 2. Start the Local Bridge Server
From this repository folder:

```powershell
.\scripts\start-server.ps1
```
*(or `python -m server.server` — uses pure Python 3.12 standard library, zero `pip install` needed!)*

You should see:
```text
Dynamic Subtitles Bridge running at http://127.0.0.1:48721
Antigravity CLI (agy): ...
```

### 3. Load the Chrome Extension
1. Open Chrome (or Edge / Brave) and go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension` folder inside this repository (`C:\Repositories\dynamic-subtitles\extension`).
4. Pin **Dynamic Subtitles** to your toolbar.

---

## Watching Amazon Prime Video with Greek (or Any Language) Subtitles

1. Open your episode (e.g., *The Walking Dead* on Amazon Prime Video) and press Play.
   - *Tip:* If Prime Video hasn't loaded a subtitle file yet, toggle English CC on once — our extension also reads Prime Video's `GetPlaybackResources` manifest to discover all available tracks automatically.
2. Click the **Dynamic Subtitles** icon in Chrome's toolbar.
3. Confirm the detected **Video** and **Source Subtitles** (e.g., `English [CC]`).
4. Pick your **Target Language** (e.g., `Greek — Ελληνικά (el)`).
5. Click **Translate & Play**:
   - **First time:** Translates Chunk 1 immediately (~35 cues) and overlays it live on your video while the remaining chunks translate in parallel and save permanently to `translations/` + `catalog.json`.
   - **Every time after:** Instant cache hit (<5ms) straight from your repository!

---

## Shared Subtitles (No Setup Needed)

Ready-made translations live in [dynamic-subtitles-transcripts](https://github.com/Tybonsai/dynamic-subtitles-transcripts). The extension reads that repository directly, so these work with only the extension installed — no `agy` and no local server:

- **This Page:** when the episode you're watching has shared subtitles, a **Shared Subtitles** card appears. Click **Play** to overlay them or **SRT** to download the file.
- **Library:** shared subtitles are listed (marked *Shared*) alongside your own and can be searched by show, episode, or language.

To share translations you've made, export them into a checkout of that repository, then commit and push it:

```powershell
git clone https://github.com/Tybonsai/dynamic-subtitles-transcripts ../dynamic-subtitles-transcripts
python scripts/export_transcripts.py ../dynamic-subtitles-transcripts
```

Only `translations/` is exported; raw captures in `sources/` stay on your machine.

---

## Zero Performance Hit & Perfect Timing

- **Exact official timestamps:** Subtitles are parsed directly from the streaming platform's official TTML2 / WebVTT / JSON3 track and mapped 1:1 by cue ID — timestamps are never regenerated or altered by the LLM.
- **Event-driven boundary scheduler:** Instead of polling on every animation frame, the Shadow-DOM overlay uses $O(\log N)$ binary search and schedules a single timer for the exact next cue start/end boundary, consuming ~0% CPU between dialogue lines and surviving fullscreen transitions cleanly.
- **Substital-style controls:** Adjust timing offset (`±50ms`, `±250ms`, or fine slider), font size, vertical position, background opacity, hide native captions, or enable **Dual Subtitles** (Greek + English).

---

## Customizing the Automated Prompt

Edit [`prompts/subtitle_translate.md`](prompts/subtitle_translate.md) anytime to tune tone, dialect, glossary rules, or SDH caption handling. Changes take effect immediately on the next translation without restarting the server.

## Translating Local Subtitle Files via CLI

```powershell
python scripts/translate_file.py path/to/episode.srt --to el --title "The Walking Dead" --episode "S01E01"
```

## Running Tests

```powershell
python -m unittest discover -s tests -v
```
