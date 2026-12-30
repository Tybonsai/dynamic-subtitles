"""Subtitle parsers, normalizers, fingerprinting, and serializers.

Supports:
- TTML2 / DFXP XML (Amazon Prime Video, Netflix, Disney+, Apple TV+)
- WebVTT (.vtt)
- SubRip (.srt)
- YouTube TimedText (json3 and srv3/transcript XML)
"""

from __future__ import annotations

import hashlib
import html
import json
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, asdict
from typing import Any, Iterable, Optional


@dataclass
class Cue:
    id: int
    start: float  # seconds
    end: float    # seconds
    text: str
    orig: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {
            "id": self.id,
            "start": round(self.start, 3),
            "end": round(self.end, 3),
            "text": self.text,
        }
        if self.orig is not None:
            d["orig"] = self.orig
        return d


# ---------------------------------------------------------------------------
# Time parsing & formatting
# ---------------------------------------------------------------------------

_RE_CLOCK_TIME = re.compile(
    r"^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,6}))?(?::(\d{1,3}))?\s*$"
)
_RE_OFFSET_TIME = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*(h|m|s|ms|f|t)\s*$")


def parse_timecode(
    expr: str,
    *,
    tick_rate: float = 10_000_000.0,
    frame_rate: float = 24.0,
    frame_rate_multiplier: float = 1.0,
) -> Optional[float]:
    """Parse TTML / WebVTT / SRT time expressions into float seconds."""
    if not expr:
        return None
    s = expr.strip()

    m_off = _RE_OFFSET_TIME.match(s)
    if m_off:
        val = float(m_off.group(1))
        unit = m_off.group(2)
        if unit == "h":
            return val * 3600.0
        if unit == "m":
            return val * 60.0
        if unit == "s":
            return val
        if unit == "ms":
            return val / 1000.0
        if unit == "t":
            return val / (tick_rate if tick_rate > 0 else 10_000_000.0)
        if unit == "f":
            eff_fps = frame_rate * frame_rate_multiplier
            return val / (eff_fps if eff_fps > 0 else 24.0)

    # Check HH:MM:SS:FF (4 colon parts, frames at the end)
    parts = s.split(":")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        h, m, sec, frames = (int(p) for p in parts)
        eff_fps = frame_rate * frame_rate_multiplier
        return h * 3600.0 + m * 60.0 + sec + (frames / (eff_fps if eff_fps > 0 else 24.0))

    m_clk = _RE_CLOCK_TIME.match(s)
    if m_clk:
        h_str, m_str, sec_str, frac_str, frame_str = m_clk.groups()
        h = int(h_str) if h_str is not None else 0
        minutes = int(m_str)
        seconds = int(sec_str)
        frac = 0.0
        if frac_str:
            frac = float("0." + frac_str)
        elif frame_str:
            eff_fps = frame_rate * frame_rate_multiplier
            frac = int(frame_str) / (eff_fps if eff_fps > 0 else 24.0)
        return h * 3600.0 + minutes * 60.0 + seconds + frac

    # Bare float seconds (e.g. YouTube XML)
    try:
        return float(s)
    except ValueError:
        return None


def format_vtt_time(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{ms:03d}"


def format_srt_time(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _local_tag(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _attr_ci(elem: ET.Element, name: str) -> Optional[str]:
    """Read an XML attribute by local name (ignoring namespace prefix)."""
    for k, v in elem.attrib.items():
        if _local_tag(k) == name:
            return v
    return None


def _clean_cue_text(text: str) -> str:
    """Normalize line endings and strip excessive horizontal spaces per line."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = []
    for line in text.split("\n"):
        cleaned = re.sub(r"[ \t]+", " ", line).strip()
        lines.append(cleaned)
    # Remove leading/trailing blank lines
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines)


_RE_STRIP_NON_ITALIC_TAGS = re.compile(
    r"</?(?!i\b|b\b|u\b)[a-zA-Z0-9._-]+(?:\s+[^>]*)?>", re.IGNORECASE
)
_RE_VTT_TIMESTAMP_TAG = re.compile(r"<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>")


def _clean_vtt_markup(text: str) -> str:
    text = _RE_VTT_TIMESTAMP_TAG.sub("", text)
    # Normalize <i.something> -> <i>
    text = re.sub(r"<i(?:\.[^>\s]+)?(?:\s+[^>]*)?>", "<i>", text, flags=re.IGNORECASE)
    text = re.sub(r"</i>", "</i>", text, flags=re.IGNORECASE)
    text = _RE_STRIP_NON_ITALIC_TAGS.sub("", text)
    text = html.unescape(text)
    return _clean_cue_text(text)


# ---------------------------------------------------------------------------
# Format detection
# ---------------------------------------------------------------------------

def detect_format(content: str, hint: Optional[str] = None) -> str:
    """Detect subtitle format: 'ttml', 'vtt', 'srt', 'json3', 'ytxml'."""
    if hint:
        h = hint.lower().strip().lstrip(".")
        if h in ("ttml", "ttml2", "dfxp", "xml"):
            if "<transcript" in content[:1000].lower() or "<timedtext" in content[:1000].lower():
                return "ytxml"
            return "ttml"
        if h in ("vtt", "webvtt"):
            return "vtt"
        if h in ("srt", "subrip"):
            return "srt"
        if h in ("json3", "json"):
            return "json3"
        if h in ("srv3", "ytxml"):
            return "ytxml"

    head = content.lstrip("\ufeff \t\r\n")[:1200]
    head_lower = head.lower()

    if head.startswith("{"):
        return "json3"
    if head.startswith("WEBVTT"):
        return "vtt"
    if "<tt" in head_lower and ("ttml" in head_lower or "ttaf1" in head_lower or "<body" in head_lower or "<p " in head_lower):
        return "ttml"
    if "<transcript" in head_lower or "<timedtext" in head_lower:
        return "ytxml"
    if "-->" in head:
        # Distinguish SRT (comma decimal) vs VTT (dot decimal)
        if re.search(r"\d{2}:\d{2}:\d{2},\d{3}\s*-->", head):
            return "srt"
        return "vtt"
    if head.startswith("<"):
        return "ttml"
    return "srt"


# ---------------------------------------------------------------------------
# TTML2 / DFXP parser (Amazon Prime Video, Netflix, Disney+, Apple TV+)
# ---------------------------------------------------------------------------

def _collect_italic_styles(root: ET.Element) -> set[str]:
    italic_ids: set[str] = set()
    for elem in root.iter():
        if _local_tag(elem.tag) == "style":
            style_id = _attr_ci(elem, "id")
            font_style = _attr_ci(elem, "fontStyle")
            if style_id and font_style and font_style.lower() == "italic":
                italic_ids.add(style_id)
    return italic_ids


def _is_italic_elem(elem: ET.Element, italic_style_ids: set[str]) -> bool:
    fs = _attr_ci(elem, "fontStyle")
    if fs and fs.lower() == "italic":
        return True
    style_ref = _attr_ci(elem, "style")
    if style_ref:
        for sid in style_ref.split():
            if sid in italic_style_ids:
                return True
    return False


def _extract_ttml_text(elem: ET.Element, italic_style_ids: set[str], inherited_italic: bool = False) -> str:
    is_italic = inherited_italic or _is_italic_elem(elem, italic_style_ids)
    parts: list[str] = []

    if elem.text:
        parts.append(elem.text)

    for child in elem:
        ctag = _local_tag(child.tag)
        if ctag == "br":
            parts.append("\n")
        elif ctag in ("span", "p"):
            child_italic = is_italic or _is_italic_elem(child, italic_style_ids)
            inner = _extract_ttml_text(child, italic_style_ids, inherited_italic=child_italic)
            if child_italic and not is_italic and inner.strip():
                parts.append(f"<i>{inner}</i>")
            else:
                parts.append(inner)
        else:
            parts.append(_extract_ttml_text(child, italic_style_ids, inherited_italic=is_italic))

        if child.tail:
            parts.append(child.tail)

    text = "".join(parts)
    if is_italic and not inherited_italic and text.strip() and not (text.startswith("<i>") and text.endswith("</i>")):
        text = f"<i>{text}</i>"
    return text


def parse_ttml(content: str) -> list[Cue]:
    raw = content.lstrip("\ufeff").strip()
    root = ET.fromstring(raw)

    tick_rate_str = _attr_ci(root, "tickRate")
    frame_rate_str = _attr_ci(root, "frameRate")
    frm_str = _attr_ci(root, "frameRateMultiplier")

    tick_rate = float(tick_rate_str) if tick_rate_str else 10_000_000.0
    frame_rate = float(frame_rate_str) if frame_rate_str else 24.0
    frame_rate_multiplier = 1.0
    if frm_str:
        nums = frm_str.split()
        if len(nums) == 2 and float(nums[1]) != 0:
            frame_rate_multiplier = float(nums[0]) / float(nums[1])

    italic_style_ids = _collect_italic_styles(root)
    cues: list[Cue] = []

    def walk(node: ET.Element, offset: float, inherited_italic: bool) -> None:
        tag = _local_tag(node.tag)
        node_italic = inherited_italic or _is_italic_elem(node, italic_style_ids)

        if tag == "p":
            begin_attr = _attr_ci(node, "begin")
            end_attr = _attr_ci(node, "end")
            dur_attr = _attr_ci(node, "dur")

            start = parse_timecode(
                begin_attr or "",
                tick_rate=tick_rate,
                frame_rate=frame_rate,
                frame_rate_multiplier=frame_rate_multiplier,
            )
            if start is None:
                return
            start += offset

            end: Optional[float] = None
            if end_attr:
                end = parse_timecode(
                    end_attr,
                    tick_rate=tick_rate,
                    frame_rate=frame_rate,
                    frame_rate_multiplier=frame_rate_multiplier,
                )
                if end is not None:
                    end += offset
            elif dur_attr:
                dur = parse_timecode(
                    dur_attr,
                    tick_rate=tick_rate,
                    frame_rate=frame_rate,
                    frame_rate_multiplier=frame_rate_multiplier,
                )
                if dur is not None:
                    end = start + dur

            if end is None or end <= start:
                end = start + 2.0

            text = _clean_cue_text(_extract_ttml_text(node, italic_style_ids, inherited_italic=node_italic))
            if text:
                cues.append(Cue(id=len(cues), start=start, end=end, text=text))
            return

        next_offset = offset
        if tag in ("body", "div"):
            b = _attr_ci(node, "begin")
            if b:
                parsed_b = parse_timecode(
                    b,
                    tick_rate=tick_rate,
                    frame_rate=frame_rate,
                    frame_rate_multiplier=frame_rate_multiplier,
                )
                if parsed_b is not None:
                    next_offset += parsed_b

        for child in node:
            walk(child, next_offset, node_italic)

    walk(root, 0.0, False)
    return _normalize_cues(cues)


# ---------------------------------------------------------------------------
# WebVTT & SRT parsers
# ---------------------------------------------------------------------------

_RE_ARROW_LINE = re.compile(
    r"^\s*([0-9:.,]+)\s*-->\s*([0-9:.,]+)(?:\s+.*)?$"
)


def parse_vtt_or_srt(content: str) -> list[Cue]:
    raw = content.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n{2,}", raw)
    cues: list[Cue] = []

    for block in blocks:
        lines = [ln for ln in block.split("\n")]
        # Skip empty / header / NOTE / STYLE / REGION blocks
        stripped_first = lines[0].strip() if lines else ""
        if not stripped_first:
            continue
        if (
            stripped_first.startswith("WEBVTT")
            or stripped_first.startswith("NOTE")
            or stripped_first.startswith("STYLE")
            or stripped_first.startswith("REGION")
        ):
            continue

        # Find timestamp arrow line (usually index 0 or 1)
        arrow_idx = -1
        m_arrow = None
        for idx, ln in enumerate(lines[:3]):
            m = _RE_ARROW_LINE.match(ln)
            if m:
                arrow_idx = idx
                m_arrow = m
                break
        if arrow_idx == -1 or m_arrow is None:
            continue

        start = parse_timecode(m_arrow.group(1))
        end = parse_timecode(m_arrow.group(2))
        if start is None or end is None:
            continue
        if end <= start:
            end = start + 1.5

        body = "\n".join(lines[arrow_idx + 1 :])
        text = _clean_vtt_markup(body)
        if text:
            cues.append(Cue(id=len(cues), start=start, end=end, text=text))

    return _normalize_cues(cues)


# ---------------------------------------------------------------------------
# YouTube JSON3 & TimedText XML parsers
# ---------------------------------------------------------------------------

def parse_json3(content: str) -> list[Cue]:
    data = json.loads(content.lstrip("\ufeff"))
    events = data.get("events", [])
    cues: list[Cue] = []

    for ev in events:
        segs = ev.get("segs")
        if not segs:
            continue
        t_start = ev.get("tStartMs")
        if t_start is None:
            continue
        dur = ev.get("dDurationMs", 2000)
        start = float(t_start) / 1000.0
        end = start + max(0.2, float(dur) / 1000.0)
        raw_text = "".join(str(seg.get("utf8", "")) for seg in segs)
        text = _clean_cue_text(raw_text)
        if text:
            cues.append(Cue(id=len(cues), start=start, end=end, text=text))

    return _normalize_cues(cues)


def parse_youtube_xml(content: str) -> list[Cue]:
    raw = content.lstrip("\ufeff").strip()
    root = ET.fromstring(raw)
    cues: list[Cue] = []

    for elem in root.iter():
        tag = _local_tag(elem.tag)
        if tag == "text":
            start = parse_timecode(_attr_ci(elem, "start") or "")
            dur = parse_timecode(_attr_ci(elem, "dur") or "2.0") or 2.0
            if start is None:
                continue
            text = _clean_cue_text(html.unescape("".join(elem.itertext())))
            if text:
                cues.append(Cue(id=len(cues), start=start, end=start + dur, text=text))
        elif tag == "p":
            t_ms = _attr_ci(elem, "t")
            d_ms = _attr_ci(elem, "d")
            if t_ms is None:
                continue
            start = float(t_ms) / 1000.0
            dur = float(d_ms) / 1000.0 if d_ms else 2.0
            text = _clean_cue_text(html.unescape("".join(elem.itertext())))
            if text:
                cues.append(Cue(id=len(cues), start=start, end=start + max(0.2, dur), text=text))

    return _normalize_cues(cues)


# ---------------------------------------------------------------------------
# Normalization, public entrypoint, fingerprinting, and serialization
# ---------------------------------------------------------------------------

def _normalize_cues(cues: list[Cue]) -> list[Cue]:
    cues.sort(key=lambda c: (c.start, c.end))
    normalized: list[Cue] = []
    for c in cues:
        text = _clean_cue_text(c.text)
        if not text:
            continue
        start = max(0.0, round(c.start, 3))
        end = round(max(start + 0.05, c.end), 3)
        normalized.append(Cue(id=len(normalized), start=start, end=end, text=text, orig=c.orig))
    return normalized


def parse_subtitles(content: str, fmt: Optional[str] = None) -> tuple[str, list[Cue]]:
    """Auto-detect and parse subtitles, returning (detected_format, cues)."""
    detected = detect_format(content, hint=fmt)
    if detected == "ttml":
        cues = parse_ttml(content)
    elif detected in ("vtt", "srt"):
        cues = parse_vtt_or_srt(content)
    elif detected == "json3":
        cues = parse_json3(content)
    elif detected == "ytxml":
        cues = parse_youtube_xml(content)
    else:
        cues = parse_vtt_or_srt(content)
    return detected, cues


def compute_source_hash(cues: Iterable[Cue]) -> str:
    """Stable SHA-256 hash over normalized cue timestamps (10ms) and text."""
    h = hashlib.sha256()
    for c in cues:
        start_cs = int(round(c.start * 100))
        end_cs = int(round(c.end * 100))
        line = f"{start_cs}|{end_cs}|{c.text.strip()}\n"
        h.update(line.encode("utf-8"))
    return h.hexdigest()


def to_vtt(cues: Iterable[Cue], header_note: Optional[str] = None) -> str:
    out = ["WEBVTT"]
    if header_note:
        out.append(f"NOTE {header_note}")
    out.append("")
    for idx, c in enumerate(cues, start=1):
        out.append(str(idx))
        out.append(f"{format_vtt_time(c.start)} --> {format_vtt_time(c.end)}")
        out.append(c.text)
        out.append("")
    return "\n".join(out)


def to_srt(cues: Iterable[Cue]) -> str:
    out: list[str] = []
    for idx, c in enumerate(cues, start=1):
        out.append(str(idx))
        out.append(f"{format_srt_time(c.start)} --> {format_srt_time(c.end)}")
        out.append(c.text)
        out.append("")
    return "\n".join(out)


def cues_from_dicts(items: list[dict[str, Any]]) -> list[Cue]:
    cues: list[Cue] = []
    for idx, item in enumerate(items):
        cues.append(
            Cue(
                id=int(item.get("id", idx)),
                start=float(item["start"]),
                end=float(item["end"]),
                text=str(item["text"]),
                orig=item.get("orig"),
            )
        )
    return _normalize_cues(cues)
