---
name: translate-subtitles
description: Translate a captured or local subtitle file (.vtt, .srt, .ttml) into any target language and save it into the Dynamic Subtitles repository (translations/ and catalog.json) while preserving exact millisecond timestamps.
---

# Translate Subtitles Into Repository

Use this workflow when the user asks to translate a subtitle file (or the latest captured episode in `sources/`) into a target language directly from an Antigravity chat session (without needing `agy` CLI).

## Steps

1. **Locate the source subtitle file**:
   - Check `sources/` for the most recently captured `.meta.json` and `.vtt` / `.ttml` file (or use the file path the user specified).
   - Parse the source file with `server.subtitle_parser.parse_subtitles()` to extract normalized cues and compute `source_hash = compute_source_hash(cues)`.

2. **Check for an existing translation**:
   - Check `TranslationRepository(Path(".")).lookup(source_hash=source_hash, target_lang=target_lang)` to avoid duplicate work unless the user asked to re-translate.

3. **Translate cues with full context and 1:1 cue alignment**:
   - Follow every rule in `prompts/subtitle_translate.md`:
     - Natural, idiomatic dialogue for native speakers (not literal word-for-word translation).
     - Consistent character names, grammatical gender, and register across the entire episode.
     - Preserve line breaks (`\n`), speaker dashes (`- `), and `<i>...</i>` tags.
     - Maintain exact 1:1 `id` alignment so timestamps remain 100% identical to the source track.
   - For long episodes (500+ cues), chunk into groups of ~60–100 cues and preserve continuity across chunks (you can fan out chunks in parallel with subagents if desired).

4. **Save to the repository**:
   - Save the translated cues using `TranslationRepository(Path(".")).save_translation(...)`, which writes both `.vtt` and `.srt` files under `translations/<show-slug>/` and updates `catalog.json` atomically.
   - Report the saved file paths so the user can immediately click **Play** in the Chrome extension's **Library** or **Saved in Repository** section.
