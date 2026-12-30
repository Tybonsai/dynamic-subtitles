"""Git-friendly repository manager for translated subtitles and catalog.json."""

from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from .subtitle_parser import Cue, parse_vtt_or_srt, to_srt, to_vtt


def slugify(value: str, fallback: str = "untitled") -> str:
    s = value.lower().strip()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = s.strip("-")
    return s[:80] or fallback


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class TranslationRepository:
    """Manages `catalog.json`, `translations/`, and `sources/` inside the repo."""

    def __init__(self, repo_root: Path):
        self.repo_root = Path(repo_root).resolve()
        self.catalog_path = self.repo_root / "catalog.json"
        self.translations_dir = self.repo_root / "translations"
        self.sources_dir = self.repo_root / "sources"
        self._lock = threading.RLock()

        self.translations_dir.mkdir(parents=True, exist_ok=True)
        self.sources_dir.mkdir(parents=True, exist_ok=True)
        if not self.catalog_path.exists():
            self._write_catalog({"version": 1, "entries": []})

    def _read_catalog(self) -> dict[str, Any]:
        with self._lock:
            if not self.catalog_path.exists():
                return {"version": 1, "entries": []}
            with self.catalog_path.open("r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict) or "entries" not in data:
                return {"version": 1, "entries": []}
            return data

    def _write_catalog(self, data: dict[str, Any]) -> None:
        with self._lock:
            tmp_path = self.catalog_path.with_suffix(".json.tmp")
            with tmp_path.open("w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
                f.write("\n")
            os.replace(tmp_path, self.catalog_path)

    def _find_existing_source_metas(self, folder: Path, source_hash: str) -> list[tuple[Path, dict[str, Any]]]:
        short_hash = source_hash[:8]
        matches: list[tuple[Path, dict[str, Any]]] = []
        for meta_path in folder.glob(f"*.{short_hash}.meta.json"):
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8"))
                if data.get("source_hash") == source_hash:
                    matches.append((meta_path, data))
            except Exception:
                continue
        return matches

    def save_source(
        self,
        raw_content: str,
        fmt: str,
        *,
        source_hash: str,
        title: str = "",
        episode_info: str = "",
        source_lang: str = "en",
        platform: str = "web",
        media_id: str = "",
        page_url: str = "",
        cues: Optional[list[Cue]] = None,
    ) -> dict[str, Any]:
        """Store captured raw source subtitle + normalized VTT + metadata in `sources/`."""
        with self._lock:
            show_slug = slugify(title or "video")
            short_hash = source_hash[:8]
            folder = self.sources_dir / show_slug
            folder.mkdir(parents=True, exist_ok=True)

            # Reuse previously captured episode_info for the same source_hash if caller left it blank
            existing_list = self._find_existing_source_metas(folder, source_hash)
            if not episode_info:
                for _, old_data in existing_list:
                    if old_data.get("episode_info"):
                        episode_info = str(old_data["episode_info"])
                        break

            ep_slug = slugify(episode_info) if episode_info else source_hash[:10]
            ext_map = {"ttml": "ttml", "vtt": "vtt", "srt": "srt", "json3": "json", "ytxml": "xml"}
            raw_ext = ext_map.get(fmt, "txt")
            stem = f"{ep_slug}.{slugify(source_lang, 'src')}.{short_hash}"

            # Remove ALL stale differently-named files for the exact same source_hash
            for old_meta_path, old_meta in existing_list:
                old_stem = old_meta_path.name[: -len(".meta.json")]
                if old_stem != stem:
                    for key in ("raw_path", "vtt_path"):
                        rel = old_meta.get(key)
                        if rel:
                            p = self.repo_root / rel
                            if p.exists():
                                p.unlink()
                    if old_meta_path.exists():
                        old_meta_path.unlink()

            raw_file = folder / f"{stem}.{raw_ext}"
            raw_file.write_text(raw_content, encoding="utf-8")

            vtt_file = folder / f"{stem}.vtt"
            if cues is not None:
                vtt_file.write_text(to_vtt(cues), encoding="utf-8")

            meta = {
                "source_hash": source_hash,
                "title": title or "Untitled Video",
                "episode_info": episode_info,
                "source_lang": source_lang,
                "platform": platform,
                "media_id": media_id,
                "page_url": page_url,
                "format": fmt,
                "cue_count": len(cues) if cues is not None else 0,
                "raw_path": str(raw_file.relative_to(self.repo_root).as_posix()),
                "vtt_path": str(vtt_file.relative_to(self.repo_root).as_posix()) if cues is not None else None,
                "captured_at": _utc_now(),
            }
            meta_file = folder / f"{stem}.meta.json"
            meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            return meta

    def save_translation(
        self,
        cues: list[Cue],
        *,
        source_hash: str,
        target_lang: str,
        target_lang_name: str,
        source_lang: str = "en",
        title: str = "Untitled Video",
        episode_info: str = "",
        platform: str = "web",
        media_id: str = "",
        page_url: str = "",
        translator: str = "agy",
    ) -> dict[str, Any]:
        """Write translated .vtt + .srt into `translations/` and upsert `catalog.json`."""
        with self._lock:
            lang_slug = slugify(target_lang, "lang")
            show_slug = slugify(title or "video")
            catalog = self._read_catalog()
            entries: list[dict[str, Any]] = catalog.get("entries", [])

            existing = None
            for e in entries:
                if e.get("source_hash") == source_hash and e.get("target_lang") == target_lang:
                    existing = e
                    break

            # Preserve existing episode_info if caller omitted it
            if not episode_info and existing and existing.get("episode_info"):
                episode_info = str(existing["episode_info"])

            ep_part = slugify(episode_info) if episode_info else "subtitles"
            short_hash = source_hash[:8]
            folder = self.translations_dir / show_slug
            folder.mkdir(parents=True, exist_ok=True)
            base_name = f"{ep_part}.{lang_slug}.{short_hash}"
            vtt_file = folder / f"{base_name}.vtt"
            srt_file = folder / f"{base_name}.srt"

            header_note = f"{title} | {episode_info} | {target_lang_name} ({target_lang}) | hash={short_hash}"
            vtt_file.write_text(to_vtt(cues, header_note=header_note), encoding="utf-8")
            srt_file.write_text(to_srt(cues), encoding="utf-8")

            entry_id = f"{show_slug}-{ep_part}-{lang_slug}-{short_hash}"
            now = _utc_now()
            rel_vtt = vtt_file.relative_to(self.repo_root).as_posix()
            rel_srt = srt_file.relative_to(self.repo_root).as_posix()

            # Clean up old differently-named files if episode_info changed (e.g. subtitles.* -> s01e01-years.*)
            if existing:
                for key, new_rel in (("vtt_path", rel_vtt), ("srt_path", rel_srt)):
                    old_rel = existing.get(key)
                    if old_rel and old_rel != new_rel:
                        old_p = self.repo_root / old_rel
                        if old_p.exists():
                            old_p.unlink()

            record = {
                "id": existing["id"] if existing else entry_id,
                "source_hash": source_hash,
                "target_lang": target_lang,
                "target_lang_name": target_lang_name,
                "source_lang": source_lang,
                "title": title or "Untitled Video",
                "episode_info": episode_info,
                "platform": platform,
                "media_id": media_id,
                "page_url": page_url,
                "cue_count": len(cues),
                "vtt_path": rel_vtt,
                "srt_path": rel_srt,
                "translator": translator,
                "created_at": existing["created_at"] if existing else now,
                "updated_at": now,
            }

            if existing:
                idx = entries.index(existing)
                entries[idx] = record
            else:
                entries.insert(0, record)

            catalog["entries"] = entries
            self._write_catalog(catalog)
            return record

    def lookup(
        self,
        *,
        source_hash: Optional[str] = None,
        media_id: Optional[str] = None,
        target_lang: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """Find matching catalog entries by source_hash and/or media_id, optionally filtered by target_lang."""
        catalog = self._read_catalog()
        entries = catalog.get("entries", [])
        matches: list[dict[str, Any]] = []
        seen: set[str] = set()

        def _add(entry: dict[str, Any]) -> None:
            eid = entry.get("id", "")
            if eid in seen:
                return
            if target_lang and entry.get("target_lang", "").lower() != target_lang.lower():
                return
            vtt_abs = self.repo_root / entry.get("vtt_path", "")
            if not vtt_abs.exists():
                return
            seen.add(eid)
            matches.append(entry)

        if source_hash:
            for e in entries:
                if e.get("source_hash") == source_hash:
                    _add(e)
        if media_id:
            for e in entries:
                if e.get("media_id") and e.get("media_id") == media_id:
                    _add(e)
        return matches

    def list_entries(
        self,
        *,
        query: Optional[str] = None,
        target_lang: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        catalog = self._read_catalog()
        entries = catalog.get("entries", [])
        q = (query or "").strip().lower()
        tl = (target_lang or "").strip().lower()
        out: list[dict[str, Any]] = []
        for e in entries:
            if tl and e.get("target_lang", "").lower() != tl:
                continue
            if q:
                hay = " ".join(
                    str(e.get(k, ""))
                    for k in ("title", "episode_info", "target_lang_name", "target_lang", "platform", "media_id")
                ).lower()
                if q not in hay:
                    continue
            out.append(e)
        return out

    def get_entry(self, entry_id: str) -> Optional[dict[str, Any]]:
        catalog = self._read_catalog()
        for e in catalog.get("entries", []):
            if e.get("id") == entry_id:
                return e
        return None

    def load_entry_cues(self, entry_id: str) -> Optional[list[Cue]]:
        entry = self.get_entry(entry_id)
        if not entry:
            return None
        vtt_abs = self.repo_root / entry["vtt_path"]
        if not vtt_abs.exists():
            return None
        return parse_vtt_or_srt(vtt_abs.read_text(encoding="utf-8"))

    def read_entry_file(self, entry_id: str, fmt: str = "vtt") -> Optional[tuple[str, str]]:
        """Return (filename, file_content) for download/export."""
        entry = self.get_entry(entry_id)
        if not entry:
            return None
        key = "srt_path" if fmt.lower() == "srt" else "vtt_path"
        rel = entry.get(key)
        if not rel:
            return None
        abs_path = self.repo_root / rel
        if not abs_path.exists():
            return None
        return abs_path.name, abs_path.read_text(encoding="utf-8")

    def delete_entry(self, entry_id: str) -> bool:
        with self._lock:
            catalog = self._read_catalog()
            entries = catalog.get("entries", [])
            target = None
            for e in entries:
                if e.get("id") == entry_id:
                    target = e
                    break
            if not target:
                return False
            entries.remove(target)
            for key in ("vtt_path", "srt_path"):
                rel = target.get(key)
                if rel:
                    p = self.repo_root / rel
                    if p.exists():
                        p.unlink()
            catalog["entries"] = entries
            self._write_catalog(catalog)
            return True
