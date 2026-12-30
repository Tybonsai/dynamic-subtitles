"""Translate any local .vtt / .srt / .ttml / .json3 subtitle file via `agy` and save to the repo.

Example:
    python scripts/translate_file.py sources/the-walking-dead/s01e01.en.vtt --to el --title "The Walking Dead" --episode "S01E01"
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from server.repository import TranslationRepository
from server.subtitle_parser import compute_source_hash, parse_subtitles
from server.translator import AgySubtitleTranslator, TranslationConfig, language_name_for_code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Translate a subtitle file into the Dynamic Subtitles repository")
    parser.add_argument("input_file", help="Path to source .vtt, .srt, .ttml, .dfxp, or .json3 file")
    parser.add_argument("--to", required=True, dest="target_lang", help="Target language code (e.g. el, es, fr, ja)")
    parser.add_argument("--to-name", dest="target_lang_name", help="Target language display name (e.g. Greek)")
    parser.add_argument("--from", dest="source_lang", default="en", help="Source language code (default: en)")
    parser.add_argument("--title", default="", help="Show or movie title (for dialogue context & folder naming)")
    parser.add_argument("--episode", default="", help="Episode info (e.g. 'S01E01 - Days Gone Bye')")
    parser.add_argument("--platform", default="local", help="Platform tag (e.g. primevideo, netflix, local)")
    parser.add_argument("--media-id", default="", help="Optional platform media ID / ASIN")
    parser.add_argument("--model", default=None, help="Optional agy --model override")
    parser.add_argument("--effort", default="low", help="Optional agy --effort override (low/medium/high, default: low)")
    parser.add_argument("--force", action="store_true", help="Re-translate even if already cached in catalog.json")
    args = parser.parse_args(argv)

    src_path = Path(args.input_file)
    if not src_path.is_file():
        print(f"Error: File not found: {src_path}", file=sys.stderr)
        return 1

    raw = src_path.read_text(encoding="utf-8", errors="replace")
    fmt, cues = parse_subtitles(raw, fmt=src_path.suffix.lstrip("."))
    if not cues:
        print("Error: No cues parsed from input file.", file=sys.stderr)
        return 1

    source_hash = compute_source_hash(cues)
    target_name = args.target_lang_name or language_name_for_code(args.target_lang)
    title = args.title or src_path.stem

    repo = TranslationRepository(REPO_ROOT)
    if not args.force:
        existing = repo.lookup(source_hash=source_hash, target_lang=args.target_lang)
        if existing:
            print(f"Already in repository: {existing[0]['vtt_path']} (use --force to re-translate)")
            return 0

    translator = AgySubtitleTranslator(REPO_ROOT)
    config = TranslationConfig(
        target_lang=args.target_lang,
        target_lang_name=target_name,
        source_lang=args.source_lang,
        title=title,
        episode_info=args.episode,
        model=args.model,
        effort=args.effort,
    )

    print(f"Parsed {len(cues)} cues ({fmt.upper()}) from {src_path.name}")
    print(f"Translating to {target_name} ({args.target_lang}) via agy...")

    def on_chunk(done: int, total: int, _chunk_map: dict[int, str]) -> None:
        print(f"  [{done}/{total}] chunk translated")

    translated = translator.translate_cues(cues, config, on_chunk_done=on_chunk)
    entry = repo.save_translation(
        translated,
        source_hash=source_hash,
        target_lang=args.target_lang,
        target_lang_name=target_name,
        source_lang=args.source_lang,
        title=title,
        episode_info=args.episode,
        platform=args.platform,
        media_id=args.media_id,
        translator="agy",
    )

    print(f"Saved VTT: {entry['vtt_path']}")
    print(f"Saved SRT: {entry['srt_path']}")
    print(f"Catalog ID: {entry['id']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
