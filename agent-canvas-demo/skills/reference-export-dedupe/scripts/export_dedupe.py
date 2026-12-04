#!/usr/bin/env python3
"""Deduplicate candidate records, verify journal whitelist tiers, and export retrieved-literature.md, RIS, BibTeX, and DOI list."""
from __future__ import annotations
import importlib.util, json, os, re, sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

_PRECISE_SCRIPT = Path(__file__).resolve().parents[2] / "nature-academic-search" / "scripts" / "search_openalex.py"


def load_wl_checker(root: Path):
    try:
        spec = importlib.util.spec_from_file_location("search_openalex_precise", _PRECISE_SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.WhitelistChecker(root)
    except Exception:
        return None


def load_input(value: str) -> dict | list:
    if value and Path(value).exists():
        return json.loads(Path(value).read_text(encoding="utf-8").lstrip("\ufeff"))
    if value:
        try:
            return json.loads(value)
        except Exception:
            return {"records": []}
    return {"records": []}


def flatten(obj) -> list[dict]:
    if isinstance(obj, list):
        return obj
    records = []
    if isinstance(obj, dict):
        if isinstance(obj.get("records"), list):
            records += obj["records"]
        for key in ("results", "manifests", "searches"):
            if isinstance(obj.get(key), list):
                for item in obj[key]:
                    records += flatten(item)
    return records


def norm_doi(v) -> str:
    return re.sub(r"^https?://(dx\.)?doi\.org/", "", str(v or "").strip().lower())


def norm_title(v) -> str:
    return re.sub(r"\W+", " ", str(v or "").lower()).strip()


def bib_key(rec: dict, idx: int) -> str:
    author = "paper"
    year = rec.get("year") or "nd"
    title = norm_title(rec.get("title")).split(" ")
    stem = next((w for w in title if len(w) > 4), "record")
    return re.sub(r"[^A-Za-z0-9_:-]", "", f"{author}{year}{stem}{idx}")


def esc_cell(val) -> str:
    return re.sub(r"\s+", " ", str(val or "").replace("|", "\\|")).strip()


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    raw = sys.argv[2] if len(sys.argv) > 2 else ""
    records = flatten(load_input(raw))
    wl = load_wl_checker(root)

    seen, out = {}, []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        doi, title = norm_doi(rec.get("doi")), norm_title(rec.get("title"))
        key = f"doi:{doi}" if doi else f"title:{title}"
        if not title or key in seen:
            continue
        seen[key] = True
        rec = dict(rec)
        rec["dedupe_key"] = key
        if wl and wl.loaded and not rec.get("whitelist_tier"):
            wl_info = wl.check(rec.get("venue_issns"), rec.get("venue"))
            rec["whitelist_status"] = wl_info.get("status")
            rec["whitelist_tier"] = wl_info.get("tier_summary")
            rec["whitelist_score"] = wl_info.get("priority_score", 0)
            if wl_info.get("canonical_issn") and wl_info["canonical_issn"] not in (rec.get("venue_issns") or []):
                rec.setdefault("venue_issns", []).insert(0, wl_info["canonical_issn"])
                rec["venue_issn_l"] = wl_info["canonical_issn"]
        out.append(rec)

    folder = root / "literature" / "exports"
    folder.mkdir(parents=True, exist_ok=True)
    run_at = datetime.now(timezone.utc).isoformat()
    (folder / "deduped-records.json").write_text(
        json.dumps({"run_at": run_at, "records": out}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (folder / "doi-list.txt").write_text(
        "\n".join(filter(None, [norm_doi(r.get("doi")) for r in out])),
        encoding="utf-8",
    )

    ris_lines, bib_lines = [], []
    md_lines = [
        "---",
        "type: literature-retrieval-catalog",
        f"created_at: {run_at}",
        f"total_candidates: {len(out)}",
        "---",
        "",
        "# 检索与筛选候选文献清单（搜—聚—分 阶段产出）",
        "",
        f"- **生成时间**：`{run_at}`",
        f"- **去重后进入全文获取队列的候选文献数**：**{len(out)}** 篇",
        "- **使用方式**：你可以在「文献订阅 → 批量下载任务」中点击 **「自动下载剩余」** 或 **「批量抓取（半自动）」** 完成全文抓取，随后回到 Pipeline 点击 **「从断点继续」** 完成证据卡核验并产出大总结报告。",
        "",
        "| # | 年份 | 期刊与白名单分区 | 标题 | DOI | OA | 来源 |",
        "|---|------|------------------|------|-----|----|------|",
    ]

    for i, r in enumerate(out, 1):
        doi_clean = norm_doi(r.get("doi"))
        doi_link = f"[{doi_clean}](https://doi.org/{doi_clean})" if doi_clean else "—"
        tier = r.get("whitelist_tier") or ""
        venue_str = f"{r.get('venue') or '未知期刊'}" + (f" ({tier})" if tier else "")
        oa_str = "OA" if r.get("is_oa") else "订阅"
        src_str = ", ".join(r.get("sources_hit") or [str(r.get("provider") or r.get("source") or "OpenAlex")])
        md_lines.append(
            f"| {i} | {esc_cell(r.get('year') or '')} | {esc_cell(venue_str)} | {esc_cell(r.get('title') or '')} | {doi_link} | {oa_str} | {esc_cell(src_str)} |"
        )
        ris_lines += [
            "TY  - JOUR",
            f"TI  - {r.get('title','')}",
            f"PY  - {r.get('year','')}",
            f"JO  - {r.get('venue','')}",
            f"DO  - {doi_clean}",
            "ER  - ",
            "",
        ]
        bib_lines += [
            f"@article{{{bib_key(r,i)},",
            f"  title = {{{r.get('title','')}}},",
            f"  year = {{{r.get('year','')}}},",
            f"  journal = {{{r.get('venue','')}}},",
            f"  doi = {{{doi_clean}}}",
            "}",
            "",
        ]

    catalog_file = folder / "retrieved-literature.md"
    catalog_file.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    (folder / "references.ris").write_text("\n".join(ris_lines), encoding="utf-8")
    (folder / "references.bib").write_text("\n".join(bib_lines), encoding="utf-8")

    catalog_rel = str(catalog_file.relative_to(root)).replace("\\", "/")
    print(json.dumps({
        "skill": "reference-export-dedupe",
        "input_records": len(records),
        "deduped_records": len(out),
        "catalog_path": catalog_rel,
        "output_dir": str(folder),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
