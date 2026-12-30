"""Automated chunked subtitle translation powered by the Antigravity CLI (`agy`)."""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

from .subtitle_parser import Cue


COMMON_LANGUAGES: list[dict[str, str]] = [
    {"code": "el", "name": "Greek", "native": "Ελληνικά"},
    {"code": "es", "name": "Spanish", "native": "Español"},
    {"code": "fr", "name": "French", "native": "Français"},
    {"code": "de", "name": "German", "native": "Deutsch"},
    {"code": "it", "name": "Italian", "native": "Italiano"},
    {"code": "pt", "name": "Portuguese", "native": "Português"},
    {"code": "nl", "name": "Dutch", "native": "Nederlands"},
    {"code": "pl", "name": "Polish", "native": "Polski"},
    {"code": "ro", "name": "Romanian", "native": "Română"},
    {"code": "tr", "name": "Turkish", "native": "Türkçe"},
    {"code": "ru", "name": "Russian", "native": "Русский"},
    {"code": "uk", "name": "Ukrainian", "native": "Українська"},
    {"code": "ar", "name": "Arabic", "native": "العربية"},
    {"code": "he", "name": "Hebrew", "native": "עברית"},
    {"code": "hi", "name": "Hindi", "native": "हिन्दी"},
    {"code": "ja", "name": "Japanese", "native": "日本語"},
    {"code": "ko", "name": "Korean", "native": "한국어"},
    {"code": "zh-Hans", "name": "Chinese (Simplified)", "native": "简体中文"},
    {"code": "zh-Hant", "name": "Chinese (Traditional)", "native": "繁體中文"},
    {"code": "sv", "name": "Swedish", "native": "Svenska"},
    {"code": "no", "name": "Norwegian", "native": "Norsk"},
    {"code": "da", "name": "Danish", "native": "Dansk"},
    {"code": "fi", "name": "Finnish", "native": "Suomi"},
    {"code": "cs", "name": "Czech", "native": "Čeština"},
    {"code": "hu", "name": "Hungarian", "native": "Magyar"},
    {"code": "bg", "name": "Bulgarian", "native": "Български"},
    {"code": "sr", "name": "Serbian", "native": "Српски"},
    {"code": "hr", "name": "Croatian", "native": "Hrvatski"},
    {"code": "vi", "name": "Vietnamese", "native": "Tiếng Việt"},
    {"code": "th", "name": "Thai", "native": "ไทย"},
    {"code": "id", "name": "Indonesian", "native": "Bahasa Indonesia"},
    {"code": "en", "name": "English", "native": "English"},
]


def language_name_for_code(code: str) -> str:
    c = (code or "").strip().lower()
    for item in COMMON_LANGUAGES:
        if item["code"].lower() == c or item["name"].lower() == c:
            return item["name"]
    return code


def find_agy_binary() -> Optional[str]:
    """Locate the Antigravity CLI (`agy`) binary across PATH and standard install dirs."""
    env_bin = os.environ.get("AGY_BIN")
    if env_bin and Path(env_bin).is_file():
        return env_bin

    for candidate in ("agy", "agy.exe", "agy.cmd"):
        found = shutil.which(candidate)
        if found:
            return found

    home = Path.home()
    local_app = Path(os.environ.get("LOCALAPPDATA", ""))
    app_data = Path(os.environ.get("APPDATA", ""))
    extra_candidates = [
        local_app / "agy" / "bin" / "agy.exe",
        home / ".local" / "bin" / "agy.exe",
        home / ".local" / "bin" / "agy.cmd",
        home / ".local" / "bin" / "agy",
        home / ".antigravity" / "bin" / "agy.exe",
        home / ".antigravity" / "bin" / "agy",
        local_app / "Programs" / "antigravity" / "bin" / "agy.exe",
        local_app / "Antigravity" / "bin" / "agy.exe",
        app_data / "npm" / "agy.cmd",
    ]
    for path in extra_candidates:
        try:
            if path.is_file():
                return str(path)
        except OSError:
            continue
    return None


def get_agy_version(agy_bin: Optional[str]) -> Optional[str]:
    if not agy_bin:
        return None
    try:
        kwargs: dict[str, Any] = {
            "capture_output": True,
            "text": True,
            "timeout": 8,
            "encoding": "utf-8",
            "errors": "replace",
        }
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.run([agy_bin, "--version"], **kwargs)
        out = (proc.stdout or proc.stderr or "").strip()
        return out.splitlines()[0] if out else None
    except Exception:
        return None


def _strip_code_fences(text: str) -> str:
    s = text.strip()
    m = re.match(r"^```(?:json)?\s*\n(.*?)\n```\s*$", s, flags=re.DOTALL | re.IGNORECASE)
    if m:
        return m.group(1).strip()
    return s


def extract_translations_payload(raw_stdout: str) -> dict[int, str]:
    """Robustly parse `agy --output-format json --json-schema ...` stdout into {cue_id: text}."""
    cleaned = _strip_code_fences(raw_stdout)
    if not cleaned:
        raise ValueError("Empty output from agy CLI")

    data: Any = None
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError:
        # Try finding the outermost JSON object if stdout contains extra lines
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            data = json.loads(cleaned[start : end + 1])
        else:
            raise ValueError(f"Could not parse JSON from agy output: {cleaned[:300]}")

    payload = _unwrap_translation_object(data)
    if not isinstance(payload, dict) or "translations" not in payload:
        raise ValueError(f"Missing 'translations' array in agy output: {str(data)[:300]}")

    result: dict[int, str] = {}
    for item in payload["translations"]:
        if isinstance(item, dict) and "id" in item and "text" in item:
            result[int(item["id"])] = str(item["text"])
    return result


def _unwrap_translation_object(obj: Any) -> Any:
    if isinstance(obj, str):
        parsed = json.loads(_strip_code_fences(obj))
        return _unwrap_translation_object(parsed)
    if isinstance(obj, dict):
        if "translations" in obj and isinstance(obj["translations"], list):
            return obj
        for key in ("structured_output", "structuredOutput", "result", "response", "output", "text", "content"):
            if key in obj and obj[key] is not None:
                val = obj[key]
                try:
                    unwrapped = _unwrap_translation_object(val)
                    if isinstance(unwrapped, dict) and "translations" in unwrapped:
                        return unwrapped
                except Exception:
                    continue
    return obj


@dataclass
class TranslationConfig:
    target_lang: str
    target_lang_name: str
    source_lang: str = "en"
    title: str = "Untitled Video"
    episode_info: str = ""
    model: Optional[str] = None
    effort: Optional[str] = "low"
    first_chunk_size: int = 35
    chunk_size: int = 60
    max_workers: int = 3
    timeout_seconds: int = 240


def make_chunks(cues: list[Cue], first_chunk_size: int = 35, chunk_size: int = 65) -> list[list[Cue]]:
    if not cues:
        return []
    chunks: list[list[Cue]] = []
    if len(cues) <= first_chunk_size:
        return [cues]
    chunks.append(cues[:first_chunk_size])
    idx = first_chunk_size
    while idx < len(cues):
        chunks.append(cues[idx : idx + chunk_size])
        idx += chunk_size
    return chunks


class AgySubtitleTranslator:
    """Orchestrates chunked, context-aware subtitle translation via `agy` CLI."""

    def __init__(
        self,
        repo_root: Path,
        *,
        agy_bin: Optional[str] = None,
        chunk_runner: Optional[Callable[[str, list[Cue], TranslationConfig], dict[int, str]]] = None,
    ):
        self.repo_root = Path(repo_root).resolve()
        self.prompt_path = self.repo_root / "prompts" / "subtitle_translate.md"
        self.schema_path = self.repo_root / "prompts" / "translation_schema.json"
        self._explicit_agy_bin = agy_bin
        self._chunk_runner = chunk_runner

    @property
    def agy_bin(self) -> Optional[str]:
        return self._explicit_agy_bin or find_agy_binary()

    def load_prompt_template(self) -> str:
        if self.prompt_path.exists():
            return self.prompt_path.read_text(encoding="utf-8")
        return (
            "Translate the following subtitle cues from {{source_language}} to {{target_language}}.\n"
            "Media: {{title}} {{episode_info}}\n"
            "Context:\n{{context_lines}}\n\n"
            "Input JSON:\n{{cues_json}}\n"
        )

    def render_prompt(
        self,
        chunk: list[Cue],
        config: TranslationConfig,
        *,
        chunk_index: int,
        total_chunks: int,
        context_cues: list[Cue],
    ) -> str:
        template = self.load_prompt_template()
        if context_cues:
            ctx_lines = "\n".join(f"- [{c.id}] {c.text.replace(chr(10), ' / ')}" for c in context_cues[-4:])
        else:
            ctx_lines = "(Opening of video — no prior lines.)"

        cues_payload = {"cues": [{"id": c.id, "text": c.text} for c in chunk]}
        replacements = {
            "{{source_language}}": language_name_for_code(config.source_lang),
            "{{target_language}}": f"{config.target_lang_name} ({config.target_lang})",
            "{{title}}": config.title or "Unknown Title",
            "{{episode_info}}": config.episode_info or "N/A",
            "{{chunk_index}}": str(chunk_index),
            "{{total_chunks}}": str(total_chunks),
            "{{context_lines}}": ctx_lines,
            "{{cues_json}}": json.dumps(cues_payload, ensure_ascii=False, indent=2),
        }
        rendered = template
        for placeholder, val in replacements.items():
            rendered = rendered.replace(placeholder, val)
        return rendered

    def _run_agy_chunk(
        self,
        rendered_prompt: str,
        chunk: list[Cue],
        config: TranslationConfig,
    ) -> dict[int, str]:
        if self._chunk_runner is not None:
            return self._chunk_runner(rendered_prompt, chunk, config)

        agy_bin = self.agy_bin
        if not agy_bin:
            raise RuntimeError(
                "Antigravity CLI ('agy') was not found on PATH. "
                "Install it in PowerShell with: irm https://antigravity.google/cli/install.ps1 | iex "
                "then run 'agy' once to sign in with your Antigravity account."
            )

        cmd = [
            agy_bin,
            "--disable-slash-commands",
            "--output-format",
            "json",
            "--json-schema",
            str(self.schema_path),
            "--print-timeout",
            f"{int(config.timeout_seconds)}s",
        ]
        if config.model:
            cmd.extend(["--model", config.model])
        if config.effort:
            cmd.extend(["--effort", config.effort])
        cmd.extend(["-p", rendered_prompt])

        kwargs: dict[str, Any] = {
            "capture_output": True,
            "timeout": config.timeout_seconds,
            "cwd": str(self.repo_root),
        }
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        proc = subprocess.run(cmd, **kwargs)
        stdout_text = proc.stdout.decode("utf-8", errors="replace")
        stderr_text = proc.stderr.decode("utf-8", errors="replace")

        if proc.returncode != 0:
            err_detail = stderr_text.strip() or stdout_text.strip() or f"exit code {proc.returncode}"
            raise RuntimeError(f"agy CLI failed ({proc.returncode}): {err_detail[:600]}")

        return extract_translations_payload(stdout_text)

    def _translate_chunk_with_retry(
        self,
        chunk: list[Cue],
        config: TranslationConfig,
        *,
        chunk_index: int,
        total_chunks: int,
        context_cues: list[Cue],
    ) -> dict[int, str]:
        rendered = self.render_prompt(
            chunk,
            config,
            chunk_index=chunk_index,
            total_chunks=total_chunks,
            context_cues=context_cues,
        )
        translated_map = self._run_agy_chunk(rendered, chunk, config)

        # Retry missing cue IDs once so 1:1 timestamp alignment never breaks
        missing = [c for c in chunk if c.id not in translated_map]
        if missing:
            retry_prompt = self.render_prompt(
                missing,
                config,
                chunk_index=chunk_index,
                total_chunks=total_chunks,
                context_cues=context_cues,
            )
            try:
                retry_map = self._run_agy_chunk(retry_prompt, missing, config)
                translated_map.update(retry_map)
            except Exception:
                pass

        # Final safety fallback per cue
        for c in chunk:
            if c.id not in translated_map or not translated_map[c.id].strip():
                translated_map[c.id] = c.text
        return translated_map

    def translate_cues(
        self,
        cues: list[Cue],
        config: TranslationConfig,
        *,
        on_chunk_done: Optional[Callable[[int, int, dict[int, str]], None]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> list[Cue]:
        """Translate all cues. Runs Chunk 1 first for instant playback start, then parallelizes the rest."""
        if not cues:
            return []

        chunks = make_chunks(cues, config.first_chunk_size, config.chunk_size)
        total_chunks = len(chunks)
        merged_translations: dict[int, str] = {}
        completed_count = 0

        if cancel_event and cancel_event.is_set():
            raise RuntimeError("Translation cancelled")

        # 1. Translate Chunk 1 immediately so the viewer can start watching within seconds
        first_chunk = chunks[0]
        first_map = self._translate_chunk_with_retry(
            first_chunk,
            config,
            chunk_index=1,
            total_chunks=total_chunks,
            context_cues=[],
        )
        merged_translations.update(first_map)
        completed_count += 1
        if on_chunk_done:
            on_chunk_done(completed_count, total_chunks, dict(first_map))

        # 2. Translate remaining chunks concurrently
        if total_chunks > 1:
            first_translated_tail = [
                Cue(id=c.id, start=c.start, end=c.end, text=first_map.get(c.id, c.text))
                for c in first_chunk[-4:]
            ]
            workers = max(1, min(config.max_workers, total_chunks - 1))

            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                future_to_idx: dict[concurrent.futures.Future[dict[int, str]], int] = {}
                for idx in range(1, total_chunks):
                    if cancel_event and cancel_event.is_set():
                        break
                    chunk = chunks[idx]
                    prev_context = first_translated_tail if idx == 1 else chunks[idx - 1][-4:]
                    fut = pool.submit(
                        self._translate_chunk_with_retry,
                        chunk,
                        config,
                        chunk_index=idx + 1,
                        total_chunks=total_chunks,
                        context_cues=prev_context,
                    )
                    future_to_idx[fut] = idx

                for fut in concurrent.futures.as_completed(future_to_idx):
                    if cancel_event and cancel_event.is_set():
                        for pending in future_to_idx:
                            pending.cancel()
                        raise RuntimeError("Translation cancelled")
                    chunk_map = fut.result()
                    merged_translations.update(chunk_map)
                    completed_count += 1
                    if on_chunk_done:
                        on_chunk_done(completed_count, total_chunks, dict(chunk_map))

        # 3. Reassemble exact-timestamp cues
        translated_cues: list[Cue] = []
        for c in cues:
            translated_cues.append(
                Cue(
                    id=c.id,
                    start=c.start,
                    end=c.end,
                    text=merged_translations.get(c.id, c.text),
                    orig=c.text,
                )
            )
        return translated_cues
