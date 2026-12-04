#!/usr/bin/env python3
"""Extract page/section-anchored evidence cards from both PDFs and captured fulltext Markdown webclips."""
from __future__ import annotations
import hashlib, json, re, sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

SECTION_PATTERNS = [
    ("Methods", re.compile(r"^(experimental( section)?|methods?|materials?\s+and\s+methods?|synthesis( procedure)?|catalyst\s+preparation|实验部分|实验方法|材料与方法|催化剂制备)\b", re.I)),
    ("Results", re.compile(r"^(results?( and discussion)?|结果(与讨论)?)\b", re.I)),
    ("Discussion", re.compile(r"^(discussion|讨论)\b", re.I)),
    ("Conclusion", re.compile(r"^(conclusions?|summary|结论|总结)\b", re.I)),
    ("Introduction", re.compile(r"^(introduction|背景|引言)\b", re.I)),
]
_STOP_SECTION = re.compile(r"^(references?|acknowledge?ments?|参考文献|致谢)\b", re.I)
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+")


def _strip_numbering(line: str) -> str:
    return re.sub(r"^(?:#+\s*)?\d*(?:[.)]\d*)*\s*", "", line).strip()


def _join_lines(lines: list[str]) -> str:
    text = ""
    for line in lines:
        if text.endswith("-"):
            text = text[:-1] + line
        elif text:
            text += " " + line
        else:
            text = line
    return text


def _sentences(lines: list[str], section: str | None, page: int | str) -> list[str]:
    if not lines:
        return []
    text = _join_lines(lines)
    tag = f"[p{page}]" + (f"[{section}]" if section else "")
    return [f"{tag} {s.strip()}" for s in _SENTENCE_SPLIT.split(text) if len(s.strip()) > 80]


def extract_text(pdf: Path):
    try:
        from pypdf import PdfReader
        reader = PdfReader(str(pdf))
        pages = []
        for i, page in enumerate(reader.pages[:16], 1):
            pages.append({"page": i, "text": (page.extract_text() or "")[:6500]})
        return pages, "pypdf"
    except Exception as e:
        data = pdf.read_bytes()[:200000].decode("latin-1", errors="ignore")
        return [{"page": 1, "text": re.sub(r"\s+", " ", data[:4000])}], f"fallback:{e}"


def parse_frontmatter(text: str) -> tuple[dict, str]:
    if not text.startswith("---"):
        return {}, text
    m = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    if not m:
        return {}, text
    fm = {}
    for line in m.group(1).splitlines():
        if ":" in line:
            k, _, v = line.partition(":")
            v = v.strip()
            if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                v = v[1:-1]
            fm[k.strip()] = v
    return fm, text[m.end():]


def card_for_pdf(pdf: Path, rel_path: str) -> dict:
    pages, method = extract_text(pdf)
    digest = hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:12]
    candidates = []
    if method == "pypdf":
        current_section = None
        for p in pages:
            body_lines, stop = [], False
            for raw_line in p["text"].split("\n"):
                line = raw_line.strip()
                if not line:
                    continue
                head = _strip_numbering(line)
                if len(head) < 60 and _STOP_SECTION.match(head):
                    stop = True
                    break
                matched = next((s for s, pat in SECTION_PATTERNS if len(head) < 60 and pat.match(head)), None)
                if matched:
                    candidates.extend(_sentences(body_lines, current_section, p["page"])[:8])
                    body_lines, current_section = [], matched
                    continue
                body_lines.append(line)
            candidates.extend(_sentences(body_lines, current_section, p["page"])[:8])
            if stop:
                break
    else:
        text = pages[0]["text"] if pages else ""
        candidates = [s.strip() for s in _SENTENCE_SPLIT.split(text) if len(s.strip()) > 80][:10]
    return {
        "id": f"evidence-{digest}",
        "source_path": rel_path,
        "reader": method,
        "evidence_tier": "direct_pdf_text" if (method == "pypdf" and candidates) else "needs_manual_review",
        "claim_candidates": candidates[:90],
        "limitations": ["automatic extraction; verify against rendered PDF before high-stakes claims"],
        "created_at": datetime.now(timezone.utc).isoformat(),
    }


def card_for_markdown(md_path: Path, rel_path: str) -> dict:
    raw = md_path.read_text(encoding="utf-8", errors="ignore")
    fm, body = parse_frontmatter(raw)
    digest = hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:12]
    current_section = "Fulltext"
    candidates = []
    body_lines = []
    block_idx = 1
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#"):
            head = _strip_numbering(line)
            if len(head) < 60 and _STOP_SECTION.match(head):
                break
            matched = next((s for s, pat in SECTION_PATTERNS if len(head) < 60 and pat.match(head)), None)
            if body_lines:
                candidates.extend(_sentences(body_lines, current_section, f"WebClip-{block_idx}")[:8])
                body_lines = []
                block_idx += 1
            if matched:
                current_section = matched
            continue
        body_lines.append(line)
        if len(body_lines) >= 25:
            candidates.extend(_sentences(body_lines, current_section, f"WebClip-{block_idx}")[:8])
            body_lines = []
            block_idx += 1
    if body_lines:
        candidates.extend(_sentences(body_lines, current_section, f"WebClip-{block_idx}")[:8])
    return {
        "id": f"evidence-{digest}",
        "source_path": rel_path,
        "doi": fm.get("doi") or "",
        "title": fm.get("title") or md_path.stem,
        "reader": "markdown_webclip",
        "evidence_tier": "direct_pdf_text" if candidates else "needs_manual_review",
        "claim_candidates": candidates[:90],
        "limitations": ["extracted from captured publisher fulltext webclip"],
        "created_at": datetime.now(timezone.utc).isoformat(),
    }


def load_input(value: str) -> dict | list:
    if not value:
        return {}
    raw = value
    possible = Path(value)
    if possible.exists() and possible.is_file():
        try:
            raw = possible.read_text(encoding="utf-8").lstrip("\ufeff")
        except Exception:
            return {}
    try:
        return json.loads(raw)
    except Exception:
        return {}


def files_from_input(root: Path, payload) -> tuple[list[tuple[Path, str]], list[tuple[Path, str]]]:
    pdf_paths = []
    md_paths = []
    if isinstance(payload, dict):
        for key in ("pdf_paths", "downloaded_paths", "paths"):
            if isinstance(payload.get(key), list):
                pdf_paths += payload[key]
        for key in ("markdown_paths", "fulltext_paths", "captured_paths"):
            if isinstance(payload.get(key), list):
                md_paths += payload[key]
        if isinstance(payload.get("results"), list):
            for item in payload["results"]:
                if isinstance(item, dict) and item.get("status") == "downloaded" and item.get("path"):
                    if str(item["path"]).lower().endswith(".md"):
                        md_paths.append(item["path"])
                    else:
                        pdf_paths.append(item["path"])
    elif isinstance(payload, list):
        pdf_paths = payload

    def resolve_list(raw_list: list, suffix: str) -> list[tuple[Path, str]]:
        seen, unique = set(), []
        for item in raw_list:
            if not item:
                continue
            p = Path(str(item))
            if not p.is_absolute():
                p = root / p
            if p.exists() and p.is_file() and p.suffix.lower() == suffix:
                resolved = p.resolve()
                key = str(resolved).lower()
                if key not in seen:
                    seen.add(key)
                    try:
                        rel = str(resolved.relative_to(root)).replace("\\", "/")
                    except ValueError:
                        rel = str(item).replace("\\", "/")
                    unique.append((resolved, rel))
        return unique

    return resolve_list(pdf_paths, ".pdf"), resolve_list(md_paths, ".md")


def write_progress(progress_file: Path, **fields):
    progress_file.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "skill": "nature-reader",
        "updated_at": datetime.now(timezone.utc).isoformat(),
        **fields,
    }
    temp = progress_file.with_suffix(".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(progress_file)


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    payload = load_input(sys.argv[2]) if len(sys.argv) > 2 else {}
    pdfs, mds = files_from_input(root, payload)
    total_files = len(pdfs) + len(mds)
    progress_file = root / "Scholarium" / "runtime" / "nature-reader-progress.json"
    started_at = datetime.now(timezone.utc).isoformat()
    write_progress(progress_file, status="running", completed=0, total=total_files, current_file=None, started_at=started_at)
    if not total_files:
        write_progress(progress_file, status="completed", completed=0, total=0, current_file=None, started_at=started_at)
        print(json.dumps({
            "skill": "nature-reader",
            "pdf_count": 0,
            "markdown_count": 0,
            "card_count": 0,
            "cards": [],
            "stopped": True,
            "stop_reason": "no_run_scoped_pdfs",
            "message": "No PDFs or fulltext webclips were provided by the current run.",
        }, ensure_ascii=False, indent=2))
        return 0

    out = root / "literature" / "evidence-cards"
    out.mkdir(parents=True, exist_ok=True)
    cards = []
    idx = 0
    for pdf, rel in pdfs:
        idx += 1
        write_progress(progress_file, status="running", completed=idx - 1, total=total_files, current_file=pdf.name, started_at=started_at)
        card = card_for_pdf(pdf, rel)
        target = out / f"{card['id']}.json"
        target.write_text(json.dumps(card, ensure_ascii=False, indent=2), encoding="utf-8")
        cards.append({**card, "card_path": str(target.relative_to(root)).replace("\\", "/")})
        write_progress(progress_file, status="running", completed=idx, total=total_files, current_file=pdf.name, started_at=started_at)

    for md, rel in mds:
        idx += 1
        write_progress(progress_file, status="running", completed=idx - 1, total=total_files, current_file=md.name, started_at=started_at)
        card = card_for_markdown(md, rel)
        target = out / f"{card['id']}.json"
        target.write_text(json.dumps(card, ensure_ascii=False, indent=2), encoding="utf-8")
        cards.append({**card, "card_path": str(target.relative_to(root)).replace("\\", "/")})
        write_progress(progress_file, status="running", completed=idx, total=total_files, current_file=md.name, started_at=started_at)

    write_progress(progress_file, status="completed", completed=len(cards), total=total_files, current_file=None, started_at=started_at)
    print(json.dumps({
        "skill": "nature-reader",
        "pdf_count": len(pdfs),
        "markdown_count": len(mds),
        "card_count": len(cards),
        "cards": cards,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
