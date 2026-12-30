"""Export saved translations into a checkout of the shared transcripts repository.

Usage:
    git clone https://github.com/Tybonsai/dynamic-subtitles-transcripts ../dynamic-subtitles-transcripts
    python scripts/export_transcripts.py ../dynamic-subtitles-transcripts

Copies `translations/` files and merges their `catalog.json` entries, keeping any
entries already in the shared catalog. Raw captures in `sources/` are never exported.
Review, commit and push the checkout yourself afterwards.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

REPO_ROOT = Path(__file__).resolve().parent.parent


def _read_entries(catalog_path: Path) -> list[dict[str, Any]]:
    if not catalog_path.exists():
        return []
    return json.loads(catalog_path.read_text(encoding="utf-8")).get("entries", [])


def strip_query(url: str) -> str:
    """Drop query/fragment so referral and session parameters are not published."""
    parts = urlsplit(url or "")
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))


def export(source_root: Path, dest_root: Path) -> list[dict[str, Any]]:
    """Copy local translations into dest_root and return the exported entries."""
    exported: list[dict[str, Any]] = []
    for entry in _read_entries(source_root / "catalog.json"):
        rels = [entry.get("vtt_path"), entry.get("srt_path")]
        if not all(rel and (source_root / rel).is_file() for rel in rels):
            print(f"Skipping {entry.get('id')}: subtitle files missing", file=sys.stderr)
            continue
        for rel in rels:
            target = dest_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source_root / rel, target)
        exported.append({**entry, "page_url": strip_query(entry.get("page_url", ""))})

    merged = {e["id"]: e for e in _read_entries(dest_root / "catalog.json")}
    merged.update({e["id"]: e for e in exported})
    entries = sorted(
        merged.values(),
        key=lambda e: (e.get("title", ""), e.get("episode_info", ""), e.get("target_lang", "")),
    )
    (dest_root / "catalog.json").write_text(
        json.dumps({"version": 1, "entries": entries}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return exported


def main() -> int:
    parser = argparse.ArgumentParser(description="Export translations to the shared transcripts repository.")
    parser.add_argument("dest", type=Path, help="Path to a checkout of dynamic-subtitles-transcripts")
    args = parser.parse_args()
    if not (args.dest / ".git").exists():
        parser.error(f"{args.dest} is not a git checkout")
    exported = export(REPO_ROOT, args.dest)
    print(f"Exported {len(exported)} translation(s) to {args.dest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
