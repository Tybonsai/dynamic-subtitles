"""Local HTTP bridge server for Dynamic Subtitles (pure Python stdlib).

Runs on 127.0.0.1:48721 and connects the Chrome extension to:
- The git-backed subtitle translation repository (`translations/`, `catalog.json`)
- Automated subtitle translation via the user's Antigravity CLI (`agy`) subscription
- Live SSE / polling progress streaming so playback starts as soon as Chunk 1 finishes
"""

from __future__ import annotations

import argparse
import json
import queue
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

from .repository import TranslationRepository
from .subtitle_parser import Cue, compute_source_hash, cues_from_dicts, parse_subtitles
from .translator import (
    COMMON_LANGUAGES,
    AgySubtitleTranslator,
    TranslationConfig,
    get_agy_version,
    language_name_for_code,
    make_chunks,
)


DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 48721


@dataclass
class SourceRecord:
    source_hash: str
    cues: list[Cue]
    fmt: str
    title: str
    episode_info: str
    source_lang: str
    platform: str
    media_id: str
    page_url: str


@dataclass
class TranslationJob:
    job_id: str
    source_hash: str
    target_lang: str
    target_lang_name: str
    source_lang: str
    title: str
    episode_info: str
    platform: str
    media_id: str
    page_url: str
    source_cues: list[Cue]
    total_chunks: int
    status: str = "running"  # running | completed | failed | cancelled
    completed_chunks: int = 0
    translated_map: dict[int, str] = field(default_factory=dict)
    entry: Optional[dict[str, Any]] = None
    error: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    _lock: threading.Lock = field(default_factory=threading.Lock)
    _subscribers: list[queue.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)

    def subscribe(self) -> queue.Queue[Optional[dict[str, Any]]]:
        q: queue.Queue[Optional[dict[str, Any]]] = queue.Queue()
        with self._lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q: queue.Queue[Optional[dict[str, Any]]]) -> None:
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def broadcast(self, event: Optional[dict[str, Any]]) -> None:
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(event)
            except Exception:
                pass

    def build_partial_cues(self) -> list[dict[str, Any]]:
        """Return full timeline with translated cues filled in wherever ready."""
        with self._lock:
            tmap = dict(self.translated_map)
        out: list[dict[str, Any]] = []
        for c in self.source_cues:
            is_translated = c.id in tmap
            out.append(
                {
                    "id": c.id,
                    "start": round(c.start, 3),
                    "end": round(c.end, 3),
                    "text": tmap[c.id] if is_translated else c.text,
                    "orig": c.text,
                    "translated": is_translated,
                }
            )
        return out

    def snapshot(self, *, include_cues: bool = True) -> dict[str, Any]:
        with self._lock:
            snap: dict[str, Any] = {
                "job_id": self.job_id,
                "status": self.status,
                "source_hash": self.source_hash,
                "target_lang": self.target_lang,
                "target_lang_name": self.target_lang_name,
                "title": self.title,
                "episode_info": self.episode_info,
                "completed_chunks": self.completed_chunks,
                "total_chunks": self.total_chunks,
                "translated_cues": len(self.translated_map),
                "total_cues": len(self.source_cues),
                "entry": self.entry,
                "error": self.error,
            }
        if include_cues:
            snap["cues"] = self.build_partial_cues()
        return snap


@dataclass
class BatchEpisodeItem:
    media_id: str
    episode_info: str
    source_lang: str
    fmt: str
    content: str
    page_url: str = ""
    status: str = "queued"  # queued | running | cached | completed | failed | cancelled
    completed_chunks: int = 0
    total_chunks: int = 0
    cue_count: int = 0
    entry: Optional[dict[str, Any]] = None
    error: Optional[str] = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "media_id": self.media_id,
            "episode_info": self.episode_info,
            "status": self.status,
            "completed_chunks": self.completed_chunks,
            "total_chunks": self.total_chunks,
            "cue_count": self.cue_count,
            "entry": self.entry,
            "error": self.error,
        }


@dataclass
class BatchJob:
    batch_id: str
    title: str
    season_label: str
    target_lang: str
    target_lang_name: str
    platform: str
    items: list[BatchEpisodeItem]
    status: str = "running"  # running | completed | cancelled | failed
    current_index: int = 0
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            done = sum(1 for it in self.items if it.status in ("completed", "cached", "failed", "cancelled"))
            translated = sum(1 for it in self.items if it.status == "completed")
            cached = sum(1 for it in self.items if it.status == "cached")
            failed = sum(1 for it in self.items if it.status == "failed")
            total = len(self.items)
            # Compute smooth overall percentage including the currently running episode's chunk progress
            progress_units = float(done)
            for it in self.items:
                if it.status == "running" and it.total_chunks > 0:
                    progress_units += min(0.99, it.completed_chunks / it.total_chunks)
            percent = int(round((progress_units / total) * 100)) if total > 0 else 100
            return {
                "batch_id": self.batch_id,
                "title": self.title,
                "season_label": self.season_label,
                "target_lang": self.target_lang,
                "target_lang_name": self.target_lang_name,
                "platform": self.platform,
                "status": self.status,
                "current_index": self.current_index,
                "done_count": done,
                "translated_count": translated,
                "cached_count": cached,
                "failed_count": failed,
                "total_count": total,
                "percent": min(100, percent),
                "items": [it.snapshot() for it in self.items],
                "created_at": self.created_at,
                "updated_at": self.updated_at,
            }


class BridgeApp:
    """Stateful application container shared by HTTP handler threads."""

    def __init__(
        self,
        repo_root: Path,
        *,
        translator: Optional[AgySubtitleTranslator] = None,
    ):
        self.repo_root = Path(repo_root).resolve()
        self.repo = TranslationRepository(self.repo_root)
        self.translator = translator or AgySubtitleTranslator(self.repo_root)
        self._lock = threading.RLock()
        self._sources: dict[str, SourceRecord] = {}
        self._jobs: dict[str, TranslationJob] = {}
        self._batches: dict[str, BatchJob] = {}
        self._active_key_to_job: dict[tuple[str, str], str] = {}

    def ingest_source(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_content = payload.get("content")
        raw_cues = payload.get("cues")
        fmt_hint = payload.get("format")

        if raw_content:
            fmt, cues = parse_subtitles(str(raw_content), fmt=fmt_hint)
        elif isinstance(raw_cues, list) and raw_cues:
            fmt = "cues"
            cues = cues_from_dicts(raw_cues)
            raw_content = ""
        else:
            raise ValueError("Provide either 'content' (raw subtitle text) or 'cues' (array)")

        if not cues:
            raise ValueError("No subtitle cues could be parsed from the provided track")

        source_hash = compute_source_hash(cues)
        title = str(payload.get("title") or "Untitled Video").strip()
        episode_info = str(payload.get("episode_info") or "").strip()
        source_lang = str(payload.get("source_lang") or "en").strip()
        platform = str(payload.get("platform") or "web").strip()
        media_id = str(payload.get("media_id") or "").strip()
        page_url = str(payload.get("page_url") or "").strip()

        rec = SourceRecord(
            source_hash=source_hash,
            cues=cues,
            fmt=fmt,
            title=title,
            episode_info=episode_info,
            source_lang=source_lang,
            platform=platform,
            media_id=media_id,
            page_url=page_url,
        )
        with self._lock:
            self._sources[source_hash] = rec

        saved_source = None
        if payload.get("save_source", True) and raw_content:
            saved_source = self.repo.save_source(
                str(raw_content),
                fmt,
                source_hash=source_hash,
                title=title,
                episode_info=episode_info,
                source_lang=source_lang,
                platform=platform,
                media_id=media_id,
                page_url=page_url,
                cues=cues,
            )

        existing = self.repo.lookup(source_hash=source_hash, media_id=media_id or None)
        return {
            "source_hash": source_hash,
            "format": fmt,
            "cue_count": len(cues),
            "duration_sec": round(cues[-1].end, 2) if cues else 0.0,
            "preview": [c.to_dict() for c in cues[:3]],
            "existing_translations": existing,
            "saved_source": saved_source,
        }

    def start_translation(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_lang = str(payload.get("target_lang") or "el").strip()
        target_lang_name = str(payload.get("target_lang_name") or language_name_for_code(target_lang)).strip()
        force = bool(payload.get("force", False))
        model = payload.get("model") or None
        effort = payload.get("effort") or "low"

        # Resolve source cues from either inline content/cues or previously ingested source_hash
        source_hash = str(payload.get("source_hash") or "").strip()
        rec: Optional[SourceRecord] = None
        if payload.get("content") or payload.get("cues"):
            ing = self.ingest_source(payload)
            source_hash = ing["source_hash"]
            with self._lock:
                rec = self._sources.get(source_hash)
        elif source_hash:
            with self._lock:
                rec = self._sources.get(source_hash)

        if rec is None:
            raise ValueError("Source subtitles not found. Provide 'content', 'cues', or an ingested 'source_hash'.")

        # Allow request payload to override metadata
        title = str(payload.get("title") or rec.title or "Untitled Video").strip()
        episode_info = str(payload.get("episode_info") or rec.episode_info or "").strip()
        source_lang = str(payload.get("source_lang") or rec.source_lang or "en").strip()
        platform = str(payload.get("platform") or rec.platform or "web").strip()
        media_id = str(payload.get("media_id") or rec.media_id or "").strip()
        page_url = str(payload.get("page_url") or rec.page_url or "").strip()

        # Instant repository cache hit!
        if not force:
            matches = self.repo.lookup(source_hash=source_hash, target_lang=target_lang)
            if matches:
                entry = matches[0]
                cached_cues = self.repo.load_entry_cues(entry["id"]) or []
                # If the cached entry was missing episode_info and we now have it, enrich & rename cleanly
                if episode_info and not entry.get("episode_info") and cached_cues:
                    entry = self.repo.save_translation(
                        cached_cues,
                        source_hash=source_hash,
                        target_lang=entry["target_lang"],
                        target_lang_name=entry.get("target_lang_name", target_lang_name),
                        source_lang=entry.get("source_lang", source_lang),
                        title=title or entry.get("title", "Untitled Video"),
                        episode_info=episode_info,
                        platform=platform or entry.get("platform", "web"),
                        media_id=media_id or entry.get("media_id", ""),
                        page_url=page_url or entry.get("page_url", ""),
                        translator=entry.get("translator", "agy"),
                    )
                # Attach original text for dual-subtitle support when counts match
                orig_by_idx = {c.id: c.text for c in rec.cues}
                cue_dicts = []
                for idx, cc in enumerate(cached_cues):
                    d = cc.to_dict()
                    if idx in orig_by_idx:
                        d["orig"] = orig_by_idx[idx]
                    d["translated"] = True
                    cue_dicts.append(d)
                return {
                    "cached": True,
                    "entry": entry,
                    "cues": cue_dicts,
                }

        # Reuse already-running job for the same (source_hash, target_lang)
        job_key = (source_hash, target_lang.lower())
        with self._lock:
            existing_job_id = self._active_key_to_job.get(job_key)
            if existing_job_id:
                existing_job = self._jobs.get(existing_job_id)
                if existing_job and existing_job.status == "running":
                    return {
                        "cached": False,
                        "reused": True,
                        **existing_job.snapshot(include_cues=True),
                    }

            chunks = make_chunks(rec.cues)
            job_id = uuid.uuid4().hex[:12]
            job = TranslationJob(
                job_id=job_id,
                source_hash=source_hash,
                target_lang=target_lang,
                target_lang_name=target_lang_name,
                source_lang=source_lang,
                title=title,
                episode_info=episode_info,
                platform=platform,
                media_id=media_id,
                page_url=page_url,
                source_cues=list(rec.cues),
                total_chunks=len(chunks),
            )
            self._jobs[job_id] = job
            self._active_key_to_job[job_key] = job_id

        config = TranslationConfig(
            target_lang=target_lang,
            target_lang_name=target_lang_name,
            source_lang=source_lang,
            title=title,
            episode_info=episode_info,
            model=model,
            effort=effort,
        )

        thread = threading.Thread(
            target=self._run_job,
            args=(job, config, job_key),
            daemon=True,
            name=f"translate-{job_id}",
        )
        thread.start()

        return {
            "cached": False,
            **job.snapshot(include_cues=False),
        }

    def _run_job(self, job: TranslationJob, config: TranslationConfig, job_key: tuple[str, str]) -> None:
        def on_chunk_done(done_chunks: int, total_chunks: int, chunk_map: dict[int, str]) -> None:
            with job._lock:
                job.translated_map.update(chunk_map)
                job.completed_chunks = done_chunks
                job.total_chunks = total_chunks
                job.updated_at = time.time()
            job.broadcast({"type": "chunk", "job": job.snapshot(include_cues=True)})

        try:
            translated_cues = self.translator.translate_cues(
                job.source_cues,
                config,
                on_chunk_done=on_chunk_done,
                cancel_event=job.cancel_event,
            )
            entry = self.repo.save_translation(
                translated_cues,
                source_hash=job.source_hash,
                target_lang=job.target_lang,
                target_lang_name=job.target_lang_name,
                source_lang=job.source_lang,
                title=job.title,
                episode_info=job.episode_info,
                platform=job.platform,
                media_id=job.media_id,
                page_url=job.page_url,
                translator="agy",
            )
            with job._lock:
                job.status = "completed"
                job.entry = entry
                job.updated_at = time.time()
            job.broadcast({"type": "complete", "job": job.snapshot(include_cues=True)})
        except Exception as exc:
            with job._lock:
                job.status = "cancelled" if job.cancel_event.is_set() else "failed"
                job.error = str(exc)
                job.updated_at = time.time()
            job.broadcast({"type": "error", "job": job.snapshot(include_cues=False)})
        finally:
            job.broadcast(None)  # End SSE streams
            with self._lock:
                if self._active_key_to_job.get(job_key) == job.job_id:
                    del self._active_key_to_job[job_key]

    def get_job(self, job_id: str) -> Optional[TranslationJob]:
        with self._lock:
            return self._jobs.get(job_id)

    def lookup_batch(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_lang = str(payload.get("target_lang") or "el").strip()
        items = payload.get("items") or []
        results: dict[str, Optional[dict[str, Any]]] = {}
        for item in items:
            if not isinstance(item, dict):
                continue
            mid = str(item.get("media_id") or "").strip()
            shash = str(item.get("source_hash") or "").strip()
            key = mid or shash
            if not key:
                continue
            matches = self.repo.lookup(
                source_hash=shash or None,
                media_id=mid or None,
                target_lang=target_lang,
            )
            results[key] = matches[0] if matches else None
        return {"target_lang": target_lang, "results": results}

    def start_batch_translation(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_episodes = payload.get("episodes")
        if not isinstance(raw_episodes, list) or not raw_episodes:
            raise ValueError("Provide a non-empty 'episodes' list to start a batch translation.")

        target_lang = str(payload.get("target_lang") or "el").strip()
        target_lang_name = str(payload.get("target_lang_name") or language_name_for_code(target_lang)).strip()
        title = str(payload.get("title") or "Untitled Series").strip()
        season_label = str(payload.get("season_label") or "").strip()
        platform = str(payload.get("platform") or "primevideo").strip()
        force = bool(payload.get("force", False))
        model = payload.get("model") or None
        effort = payload.get("effort") or "low"

        items: list[BatchEpisodeItem] = []
        for ep in raw_episodes:
            if not isinstance(ep, dict):
                continue
            items.append(
                BatchEpisodeItem(
                    media_id=str(ep.get("media_id") or "").strip(),
                    episode_info=str(ep.get("episode_info") or "").strip(),
                    source_lang=str(ep.get("source_lang") or "en").strip(),
                    fmt=str(ep.get("format") or "ttml").strip(),
                    content=str(ep.get("content") or ""),
                    page_url=str(ep.get("page_url") or "").strip(),
                )
            )
        if not items:
            raise ValueError("No valid episode payloads found in batch request.")

        batch_id = f"batch-{uuid.uuid4().hex[:10]}"
        batch = BatchJob(
            batch_id=batch_id,
            title=title,
            season_label=season_label,
            target_lang=target_lang,
            target_lang_name=target_lang_name,
            platform=platform,
            items=items,
        )
        with self._lock:
            self._batches[batch_id] = batch

        thread = threading.Thread(
            target=self._run_batch,
            args=(batch, force, model, effort),
            daemon=True,
            name=f"season-{batch_id}",
        )
        thread.start()
        return batch.snapshot()

    def _run_batch(self, batch: BatchJob, force: bool, model: Optional[str], effort: Optional[str]) -> None:
        try:
            for idx, item in enumerate(batch.items):
                if batch.cancel_event.is_set():
                    with batch._lock:
                        item.status = "cancelled"
                        batch.updated_at = time.time()
                    continue

                with batch._lock:
                    batch.current_index = idx
                    item.status = "running"
                    batch.updated_at = time.time()

                try:
                    # 1. Quick media_id cache check before parsing (unless force)
                    if not force and item.media_id:
                        existing = self.repo.lookup(media_id=item.media_id, target_lang=batch.target_lang)
                        if existing:
                            with batch._lock:
                                item.status = "cached"
                                item.entry = existing[0]
                                item.cue_count = int(existing[0].get("cue_count") or 0)
                                batch.updated_at = time.time()
                            continue

                    if not item.content.strip():
                        raise ValueError("Missing subtitle content for episode.")

                    fmt, cues = parse_subtitles(item.content, fmt=item.fmt)
                    if not cues:
                        raise ValueError("No cues could be parsed from episode subtitle track.")
                    source_hash = compute_source_hash(cues)

                    # Save source copy cleanly into sources/
                    self.repo.save_source(
                        item.content,
                        fmt,
                        source_hash=source_hash,
                        title=batch.title,
                        episode_info=item.episode_info,
                        source_lang=item.source_lang,
                        platform=batch.platform,
                        media_id=item.media_id,
                        page_url=item.page_url,
                        cues=cues,
                    )

                    # 2. Exact source_hash cache check (unless force)
                    if not force:
                        existing_hash = self.repo.lookup(source_hash=source_hash, target_lang=batch.target_lang)
                        if existing_hash:
                            with batch._lock:
                                item.status = "cached"
                                item.entry = existing_hash[0]
                                item.cue_count = len(cues)
                                batch.updated_at = time.time()
                            continue

                    chunks = make_chunks(cues)
                    with batch._lock:
                        item.cue_count = len(cues)
                        item.total_chunks = len(chunks)
                        item.completed_chunks = 0
                        batch.updated_at = time.time()

                    cfg = TranslationConfig(
                        target_lang=batch.target_lang,
                        target_lang_name=batch.target_lang_name,
                        source_lang=item.source_lang,
                        title=batch.title,
                        episode_info=item.episode_info,
                        model=model,
                        effort=effort,
                    )

                    def on_ep_chunk(done_c: int, total_c: int, _cmap: dict[int, str], _it: BatchEpisodeItem = item) -> None:
                        with batch._lock:
                            _it.completed_chunks = done_c
                            _it.total_chunks = total_c
                            batch.updated_at = time.time()

                    translated_cues = self.translator.translate_cues(
                        cues,
                        cfg,
                        on_chunk_done=on_ep_chunk,
                        cancel_event=batch.cancel_event,
                    )
                    entry = self.repo.save_translation(
                        translated_cues,
                        source_hash=source_hash,
                        target_lang=batch.target_lang,
                        target_lang_name=batch.target_lang_name,
                        source_lang=item.source_lang,
                        title=batch.title,
                        episode_info=item.episode_info,
                        platform=batch.platform,
                        media_id=item.media_id,
                        page_url=item.page_url,
                        translator="agy",
                    )
                    with batch._lock:
                        item.status = "completed"
                        item.entry = entry
                        item.completed_chunks = item.total_chunks
                        # Free raw content memory once saved
                        item.content = ""
                        batch.updated_at = time.time()
                except Exception as exc:
                    with batch._lock:
                        item.status = "cancelled" if batch.cancel_event.is_set() else "failed"
                        item.error = str(exc)
                        batch.updated_at = time.time()

            with batch._lock:
                if batch.cancel_event.is_set():
                    batch.status = "cancelled"
                elif all(it.status == "failed" for it in batch.items):
                    batch.status = "failed"
                else:
                    batch.status = "completed"
                batch.updated_at = time.time()
        except Exception:
            with batch._lock:
                batch.status = "failed"
                batch.updated_at = time.time()

    def get_batch(self, batch_id: str) -> Optional[BatchJob]:
        with self._lock:
            return self._batches.get(batch_id)

    def list_batches(self) -> list[dict[str, Any]]:
        with self._lock:
            batches = sorted(self._batches.values(), key=lambda b: b.created_at, reverse=True)
        return [b.snapshot() for b in batches[:10]]


def make_handler(app: BridgeApp) -> type[BaseHTTPRequestHandler]:
    class BridgeRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Compact structured log to stderr
            sys.stderr.write(f"[dynamic-subtitles] {self.address_string()} - {format % args}\n")

        def _send_cors_headers(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            if length > 60 * 1024 * 1024:  # 60 MB safety limit for season batches
                raise ValueError("Request body too large")
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = parse_qs(parsed.query)

            try:
                if path == "/api/health":
                    agy_bin = app.translator.agy_bin
                    self._send_json(
                        {
                            "ok": True,
                            "agy_available": agy_bin is not None,
                            "agy_path": agy_bin,
                            "agy_version": get_agy_version(agy_bin),
                            "repo_root": str(app.repo_root),
                            "catalog_count": len(app.repo.list_entries()),
                            "prompt_path": str(app.translator.prompt_path),
                        }
                    )
                    return

                if path == "/api/languages":
                    self._send_json({"languages": COMMON_LANGUAGES})
                    return

                if path == "/api/catalog":
                    q = qs.get("q", [None])[0]
                    lang = qs.get("lang", [None])[0]
                    entries = app.repo.list_entries(query=q, target_lang=lang)
                    self._send_json({"entries": entries})
                    return

                if path == "/api/prompt":
                    self._send_json(
                        {
                            "path": str(app.translator.prompt_path),
                            "content": app.translator.load_prompt_template(),
                        }
                    )
                    return

                if path == "/api/batch":
                    self._send_json({"batches": app.list_batches()})
                    return

                if path.startswith("/api/batch/"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        batch = app.get_batch(parts[3])
                        if not batch:
                            self._send_json({"error": "Batch job not found"}, HTTPStatus.NOT_FOUND)
                            return
                        self._send_json(batch.snapshot())
                        return

                if path.startswith("/api/jobs/"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        job = app.get_job(parts[3])
                        if not job:
                            self._send_json({"error": "Job not found"}, HTTPStatus.NOT_FOUND)
                            return
                        include_cues = qs.get("cues", ["1"])[0] != "0"
                        self._send_json(job.snapshot(include_cues=include_cues))
                        return
                    if len(parts) == 5 and parts[4] == "stream":
                        job = app.get_job(parts[3])
                        if not job:
                            self._send_json({"error": "Job not found"}, HTTPStatus.NOT_FOUND)
                            return
                        self._stream_job_sse(job)
                        return

                if path.startswith("/api/entries/"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        entry_id = parts[3]
                        entry = app.repo.get_entry(entry_id)
                        if not entry:
                            self._send_json({"error": "Entry not found"}, HTTPStatus.NOT_FOUND)
                            return
                        cues = app.repo.load_entry_cues(entry_id) or []
                        self._send_json(
                            {
                                "entry": entry,
                                "cues": [{**c.to_dict(), "translated": True} for c in cues],
                            }
                        )
                        return
                    if len(parts) == 5 and parts[4] == "download":
                        entry_id = parts[3]
                        fmt = qs.get("format", ["vtt"])[0]
                        result = app.repo.read_entry_file(entry_id, fmt=fmt)
                        if not result:
                            self._send_json({"error": "Entry file not found"}, HTTPStatus.NOT_FOUND)
                            return
                        fname, content = result
                        body = content.encode("utf-8")
                        ctype = "text/vtt; charset=utf-8" if fmt.lower() == "vtt" else "application/x-subrip; charset=utf-8"
                        self.send_response(HTTPStatus.OK)
                        self._send_cors_headers()
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return

                self._send_json({"error": f"Not found: {path}"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            try:
                body = self._read_json_body()

                if path == "/api/lookup/batch":
                    self._send_json(app.lookup_batch(body))
                    return

                if path == "/api/batch/translate":
                    self._send_json(app.start_batch_translation(body))
                    return

                if path.startswith("/api/batch/") and path.endswith("/cancel"):
                    batch_id = path.split("/")[3]
                    batch = app.get_batch(batch_id)
                    if not batch:
                        self._send_json({"error": "Batch job not found"}, HTTPStatus.NOT_FOUND)
                        return
                    batch.cancel_event.set()
                    self._send_json({"ok": True, "batch_id": batch_id})
                    return

                if path == "/api/lookup":
                    matches = app.repo.lookup(
                        source_hash=body.get("source_hash") or None,
                        media_id=body.get("media_id") or None,
                        target_lang=body.get("target_lang") or None,
                    )
                    resp: dict[str, Any] = {"matches": matches}
                    if body.get("include_cues") and matches:
                        cues = app.repo.load_entry_cues(matches[0]["id"]) or []
                        resp["cues"] = [{**c.to_dict(), "translated": True} for c in cues]
                    self._send_json(resp)
                    return

                if path == "/api/ingest":
                    result = app.ingest_source(body)
                    self._send_json(result)
                    return

                if path == "/api/translate":
                    result = app.start_translation(body)
                    self._send_json(result)
                    return

                if path.startswith("/api/jobs/") and path.endswith("/cancel"):
                    job_id = path.split("/")[3]
                    job = app.get_job(job_id)
                    if not job:
                        self._send_json({"error": "Job not found"}, HTTPStatus.NOT_FOUND)
                        return
                    job.cancel_event.set()
                    self._send_json({"ok": True, "job_id": job_id})
                    return

                self._send_json({"error": f"Not found: {path}"}, HTTPStatus.NOT_FOUND)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def do_PUT(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            try:
                body = self._read_json_body()
                if path == "/api/prompt":
                    content = body.get("content")
                    if not isinstance(content, str) or not content.strip():
                        self._send_json({"error": "Prompt content must be a non-empty string"}, HTTPStatus.BAD_REQUEST)
                        return
                    app.translator.prompt_path.parent.mkdir(parents=True, exist_ok=True)
                    app.translator.prompt_path.write_text(content, encoding="utf-8")
                    self._send_json({"ok": True, "path": str(app.translator.prompt_path)})
                    return
                self._send_json({"error": f"Not found: {path}"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def do_DELETE(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            try:
                if path.startswith("/api/entries/"):
                    entry_id = path.split("/")[3]
                    deleted = app.repo.delete_entry(entry_id)
                    if not deleted:
                        self._send_json({"error": "Entry not found"}, HTTPStatus.NOT_FOUND)
                        return
                    self._send_json({"ok": True, "deleted": entry_id})
                    return
                self._send_json({"error": f"Not found: {path}"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)

        def _stream_job_sse(self, job: TranslationJob) -> None:
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

            q = job.subscribe()
            try:
                # Immediately push current state
                init_evt = {"type": "state", "job": job.snapshot(include_cues=True)}
                self.wfile.write(f"data: {json.dumps(init_evt, ensure_ascii=False)}\n\n".encode("utf-8"))
                self.wfile.flush()

                if job.status != "running":
                    return

                while True:
                    try:
                        event = q.get(timeout=15.0)
                    except queue.Empty:
                        # Keepalive comment
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                        if job.status != "running":
                            break
                        continue
                    if event is None:
                        break
                    self.wfile.write(f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8"))
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                job.unsubscribe(q)

    return BridgeRequestHandler


def create_server(
    repo_root: Path,
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    translator: Optional[AgySubtitleTranslator] = None,
) -> tuple[ThreadingHTTPServer, BridgeApp]:
    app = BridgeApp(repo_root, translator=translator)
    handler_cls = make_handler(app)
    httpd = ThreadingHTTPServer((host, port), handler_cls)
    httpd.daemon_threads = True
    return httpd, app


def main(argv: Optional[list[str]] = None) -> None:
    parser = argparse.ArgumentParser(description="Dynamic Subtitles local bridge server")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument(
        "--repo",
        default=str(Path(__file__).resolve().parent.parent),
        help="Path to the dynamic-subtitles repository root",
    )
    args = parser.parse_args(argv)

    httpd, app = create_server(Path(args.repo), host=args.host, port=args.port)
    agy_path = app.translator.agy_bin
    print(f"Dynamic Subtitles Bridge running at http://{args.host}:{args.port}")
    print(f"Repository: {app.repo_root}")
    print(f"Antigravity CLI (agy): {agy_path or 'NOT FOUND (install with: irm https://antigravity.google/cli/install.ps1 | iex)'}")
    print("Press Ctrl+C to stop.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
