#!/usr/bin/env python3
"""Generate the Comprehensive Literature Evidence Review Report (Research/literature-comprehensive-report.md) and deep-research-synthesis.json."""
from __future__ import annotations
import json, re, sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def load_input(value: str) -> dict:
    if not value:
        return {}
    try:
        candidate = Path(value)
        if candidate.exists() and candidate.is_file():
            return json.loads(candidate.read_text(encoding="utf-8").lstrip("\ufeff"))
    except OSError:
        pass
    try:
        return json.loads(value)
    except Exception:
        return {}


def scope_filter(payload: dict) -> set[str] | None:
    paths = (
        payload.get("card_source_paths")
        or payload.get("pdf_paths")
        or payload.get("all_source_paths")
    )
    if not isinstance(paths, list) or not paths:
        return None
    return {Path(str(p)).name for p in paths if p}


def norm_doi(v: str | None) -> str:
    return re.sub(r"^https?://(?:dx\.)?doi\.org/", "", str(v or "").strip().lower())


def esc_cell(val) -> str:
    return re.sub(r"\s+", " ", str(val or "").replace("|", "\\|")).strip()


def match_record_to_card(rec: dict, cards: list[dict], downloaded_paths: list[str]) -> tuple[dict | None, str]:
    doi = norm_doi(rec.get("doi"))
    title_tokens = [t for t in re.findall(r"[a-z0-9]{5,}", str(rec.get("title") or "").lower())][:8]
    doi_variants = {doi, doi.replace("/", "_"), doi.replace("/", "-"), doi.replace("/", ".")} if doi else set()
    for c in cards:
        sp = str(c.get("source_path") or "").lower()
        c_doi = norm_doi(c.get("doi"))
        if doi and (c_doi == doi or any(v and v in sp for v in doi_variants)):
            return c, "已获取"
        if len(title_tokens) >= 3 and sum(1 for t in title_tokens if t in sp) >= 3:
            return c, "已获取"
    for dp in downloaded_paths:
        dp_low = str(dp).lower()
        if doi and any(v and v in dp_low for v in doi_variants):
            return None, "已获取"
        if len(title_tokens) >= 3 and sum(1 for t in title_tokens if t in dp_low) >= 3:
            return None, "已获取"
    return None, "未获取(仅摘要)"


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    payload = load_input(sys.argv[2] if len(sys.argv) > 2 else "")
    scope = scope_filter(payload)

    records_file = root / "literature" / "exports" / "deduped-records.json"
    audit_file = root / "literature" / "exports" / "stage1-search-precise-audit.json"
    cards_dir = root / "literature" / "evidence-cards"

    records = json.loads(records_file.read_text(encoding="utf-8")).get("records", []) if records_file.exists() else []
    audit = json.loads(audit_file.read_text(encoding="utf-8")) if audit_file.exists() else {}

    cards = []
    skipped_out_of_scope = 0
    if cards_dir.exists():
        for file in sorted(cards_dir.glob("*.json")):
            try:
                card = json.loads(file.read_text(encoding="utf-8"))
            except Exception:
                continue
            if scope is not None and Path(str(card.get("source_path") or "")).name not in scope:
                skipped_out_of_scope += 1
                continue
            cards.append(card)

    direct = [c for c in cards if c.get("evidence_tier") == "direct_pdf_text"]

    # Optional structured extraction/validation payload passed from Pipeline
    topic = str(payload.get("topic") or audit.get("query") or "文献检索与全文证据核验")
    protocol = payload.get("protocol") if isinstance(payload.get("protocol"), dict) else {}
    validation = payload.get("validation") if isinstance(payload.get("validation"), dict) else {}
    extraction = payload.get("extraction") if isinstance(payload.get("extraction"), dict) else {}
    downloaded_paths = payload.get("downloaded_paths") or payload.get("card_source_paths") or []
    agent_report_md = str(payload.get("agent_report_markdown") or "").strip()

    val_by_path: dict[str, dict] = {}
    for vp in (validation.get("papers") or []):
        if isinstance(vp, dict) and vp.get("source_path"):
            val_by_path[str(vp["source_path"])] = vp
            val_by_path[Path(str(vp["source_path"])).name] = vp

    ext_by_path: dict[str, dict] = {}
    for ep in (extraction.get("papers") or []):
        if isinstance(ep, dict) and ep.get("source_path"):
            ext_by_path[str(ep["source_path"])] = ep
            ext_by_path[Path(str(ep["source_path"])).name] = ep

    established_evidence = []
    sample_highlights = []
    for c in direct:
        sp = str(c.get("source_path") or "")
        vp = val_by_path.get(sp) or val_by_path.get(Path(sp).name) or {}
        ep = ext_by_path.get(sp) or ext_by_path.get(Path(sp).name) or {}
        evs = vp.get("structure_evidence") or ep.get("text_evidence") or []
        added_structured = False
        for se in evs[:3]:
            if isinstance(se, dict) and se.get("claim"):
                loc = se.get("locator") or "[Fulltext]"
                sid = se.get("sample_id") or ""
                prefix = f"[{Path(sp).name} {loc}" + (f" · {sid}" if sid else "") + "]"
                established_evidence.append(f"{prefix} {se.get('claim')}")
                added_structured = True
        samples = vp.get("samples") or ep.get("samples") or []
        if samples and vp.get("status") != "rejected":
            s_names = ", ".join(str(s.get("label") or s.get("sample_id")) for s in samples[:4] if isinstance(s, dict))
            if s_names:
                sample_highlights.append(f"[{Path(sp).name}] ({vp.get('status', 'reviewed')}) 样品：{s_names}")
        if not added_structured:
            for claim in (c.get("claim_candidates") or []):
                cl_str = str(claim).strip()
                if "来源：http" in cl_str or "Search for other works" in cl_str or "Article navigation" in cl_str:
                    continue
                established_evidence.append(f"[{Path(sp).name}] {cl_str}")
                break

    run_at = datetime.now(timezone.utc).isoformat()
    out_dir = root / "Research"
    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = out_dir / "literature-comprehensive-report.md"
    report_rel = str(report_path.relative_to(root)).replace("\\", "/")

    # Build comprehensive markdown report (搜—聚—分—验—合 大总结报告)
    md = [
        "---",
        "type: literature-comprehensive-report",
        f"created_at: {run_at}",
        f"topic: {json.dumps(topic, ensure_ascii=False)}",
        f"candidate_records: {len(records)}",
        f"evidence_cards: {len(cards)}",
        f"direct_fulltext_cards: {len(direct)}",
        "---",
        "",
        f"# 文献检索、全文证据核验与综合研究大总结报告",
        "",
        f"- **研究主题 / 科学问题**：{topic}",
        f"- **生成时间**：`{run_at}`",
        f"- **候选文献池（白名单过筛去重）**：**{len(records)}** 篇",
        f"- **本轮已读取全文/网页全文证据卡**：**{len(cards)}** 张（其中直接全文提取 **{len(direct)}** 张）",
        "",
        "---",
        "",
        "## 一、 搜—聚—分 阶段审计与期刊白名单核验汇总",
        "",
    ]

    counts = audit.get("counts") or {}
    if counts:
        md += [
            f"- **多源原始命中总数**：{counts.get('raw_total', len(records))} 条（OpenAlex + Crossref + Semantic Scholar + PubMed + 引文雪球追踪）",
            f"- **去重后唯一文献数**：{counts.get('deduped_total', len(records))} 篇",
            f"- **DOI 元数据与摘要回填数**：{counts.get('doi_backfilled', 0)} 篇",
            f"- **白名单精确通过（`WHITELIST`）**：**{counts.get('whitelist_kept', len(records))}** 篇",
            f"- **期刊名模糊匹配待核验（`PENDING_VERIFY`，未自动放行）**：**{counts.get('pending_verify', 0)}** 篇",
            f"- **黑名单/预警/会议/未收录排除**：**{counts.get('excluded_blacklist_or_not_included', 0)}** 篇",
            "",
        ]

    hard_constraints = protocol.get("hard_constraints") or []
    if hard_constraints:
        md.append("### 目标结构与实验条件硬约束协议（筛选与全文核验准则）")
        md.append("")
        md.append("| 约束 ID | 约束维度 | 硬性要求 |")
        md.append("|---------|----------|----------|")
        for hc in hard_constraints:
            if isinstance(hc, dict):
                md.append(f"| `{esc_cell(hc.get('id'))}` | {esc_cell(hc.get('label'))} | {esc_cell(hc.get('requirement'))} |")
        md.append("")

    md += [
        "---",
        "",
        "## 二、 文献全文获取状态与证据核验总表（四态追踪）",
        "",
        "| # | 年份 | 期刊与白名单分区 | 标题 | DOI | 正文获取状态 | 结构核验状态 | 方法完整性 | 原文证据页码/定位 |",
        "|---|------|------------------|------|-----|--------------|--------------|------------|-------------------|",
    ]

    used_card_paths = set()
    for idx, rec in enumerate(records, 1):
        doi_clean = norm_doi(rec.get("doi"))
        doi_link = f"[{doi_clean}](https://doi.org/{doi_clean})" if doi_clean else "—"
        tier = rec.get("whitelist_tier") or ""
        venue_str = f"{rec.get('venue') or '未知期刊'}" + (f" ({tier})" if tier else "")
        card, acq_status = match_record_to_card(rec, cards, downloaded_paths)
        sp = str(card.get("source_path") or "") if card else ""
        if sp:
            used_card_paths.add(sp)
        vp = (val_by_path.get(sp) or val_by_path.get(Path(sp).name) or {}) if sp else {}
        struct_status = vp.get("status") or ("direct_pdf_text" if card else "abstract_only")
        proc_status = vp.get("procedure_status") or ("checked_in_card" if card else "not_checked")
        locators = []
        for ev_list in (vp.get("structure_evidence") or [], vp.get("procedure_evidence") or [], vp.get("figure_evidence") or []):
            for ev in ev_list:
                if isinstance(ev, dict) and ev.get("locator") and ev["locator"] not in locators:
                    locators.append(str(ev["locator"]))
        if not locators and card:
            for cl in (card.get("claim_candidates") or [])[:3]:
                m_loc = re.match(r"^(\[[^\]]+\](?:\[[^\]]+\])?)", str(cl))
                if m_loc and m_loc.group(1) not in locators:
                    locators.append(m_loc.group(1))
        loc_str = ", ".join(locators[:4]) if locators else ("[仅摘要]" if not card else "[正文已提取]")
        md.append(
            f"| {idx} | {esc_cell(rec.get('year') or '')} | {esc_cell(venue_str)} | {esc_cell(rec.get('title') or '')} | {doi_link} | {acq_status} | `{esc_cell(struct_status)}` | `{esc_cell(proc_status)}` | {esc_cell(loc_str)} |"
        )

    md.append("")
    md.append("---")
    md.append("")
    md.append("## 三、 逐篇全文证据卡与原文页码锚定详情（验阶段产出）")
    md.append("")

    if not cards:
        md.append("> 当前尚无已解析的全文证据卡；以下结论仅限题录与摘要级线索。")
        md.append("")
    else:
        for c_idx, card in enumerate(cards, 1):
            sp = str(card.get("source_path") or "")
            sp_name = Path(sp).name
            vp = val_by_path.get(sp) or val_by_path.get(sp_name) or {}
            ep = ext_by_path.get(sp) or ext_by_path.get(sp_name) or {}
            md.append(f"### {c_idx}. `{sp_name}`")
            md.append(f"- **文件路径**：`{sp}`")
            if card.get("doi"):
                md.append(f"- **DOI**：`{card.get('doi')}`")
            md.append(f"- **证据层级**：`{card.get('evidence_tier')}`（解析器：`{card.get('reader')}`）")
            if vp:
                md.append(f"- **结构证据核验结论**：`{vp.get('status', 'needs_manual_review')}` | **目标样品 ID**：`{vp.get('target_sample_id') or '未指定'}` | **合成方法状态**：`{vp.get('procedure_status', 'not_checked')}` | **图像核查状态**：`{vp.get('visual_status', 'not_applicable')}`")
                if vp.get("reason"):
                    md.append(f"- **核验判定依据**：{vp.get('reason')}")
            samples = vp.get("samples") or ep.get("samples") or []
            if samples:
                sample_strs = [f"`{s.get('sample_id')}`: {s.get('label')}" for s in samples if isinstance(s, dict)]
                if sample_strs:
                    md.append(f"- **识别到的实验样品体系**：{' ； '.join(sample_strs)}")
            struct_evs = vp.get("structure_evidence") or ep.get("text_evidence") or []
            if struct_evs:
                md.append("- **结构与机理原文证据（带页码/小节定位）**：")
                for ev in struct_evs[:6]:
                    if isinstance(ev, dict):
                        md.append(f"  - `{ev.get('locator', '[正文]')}`（样品 `{ev.get('sample_id', '-')}`）：**{ev.get('claim', '')}** —— 原文摘录：*\"{ev.get('quote', '')}\"*")
            proc_evs = vp.get("procedure_evidence") or ep.get("procedure_evidence") or []
            if proc_evs:
                md.append("- **合成方法与实验条件证据（带页码/小节定位）**：")
                for ev in proc_evs[:5]:
                    if isinstance(ev, dict):
                        md.append(f"  - `{ev.get('locator', '[Methods]')}`（样品 `{ev.get('sample_id', '-')}`）：**{ev.get('claim', '')}** —— 原文摘录：*\"{ev.get('quote', '')}\"*")
            fig_evs = vp.get("figure_evidence") or ep.get("visual_evidence") or []
            if fig_evs:
                md.append("- **图表与形貌表征定位**：")
                for ev in fig_evs[:5]:
                    if isinstance(ev, dict):
                        md.append(f"  - `{ev.get('locator', '')}` `{ev.get('figure_id', '')}`（样品 `{ev.get('sample_id', '-')}`）：{ev.get('observation', '')}")
            if not struct_evs and not proc_evs:
                md.append("- **正文页码锚定关键摘录**：")
                for cl in (card.get("claim_candidates") or [])[:6]:
                    md.append(f"  - {cl}")
            lims = vp.get("limitations") or ep.get("limitations") or card.get("limitations") or []
            if lims:
                md.append(f"- **局限与待核查项**：{' ； '.join(str(x) for x in lims)}")
            md.append("")

    md.append("---")
    md.append("")
    md.append("## 四、 跨文献深度综合分析与研究空白总结（合阶段产出）")
    md.append("")
    if agent_report_md:
        md.append(agent_report_md)
        md.append("")
    else:
        md += [
            "### 1. 已确立的直接全文证据要点",
            "",
            *([f"- {item}" for item in established_evidence[:15]] or ["- 暂无直接全文提取证据。"]),
            "",
            "### 2. 候选文献池中的间接线索（仅摘要/题录，待补充全文验证）",
            "",
            *([f"- {r.get('title')} ({r.get('venue') or '未知期刊'}, {r.get('year') or 'nd'}, DOI: `{norm_doi(r.get('doi')) or '无'}`)" for r in records[:12] if r.get("title")] or ["- 无"]),
            "",
            "### 3. 证据缺口与下一步实验/检索建议",
            "",
            "- **样品构型与空间位点核对**：严格区分核壳包覆（core-shell `@`）、表面负载（supported `/`）与物理混合（mixture），避免将不同样品体系的表征结论拼接。",
            "- **合成参数—表征证据—机理结论三元对齐**：对标记为 `partially_verified` 或 `needs_manual_review` 的论文，重点核查其 Supporting Information (SI) 中的合成配方、TEM/EDS 元素分布与对照实验。",
            "",
        ]

    report_path.write_text("\n".join(md) + "\n", encoding="utf-8")

    synthesis = {
        "created_at": run_at,
        "topic": topic,
        "record_count": len(records),
        "evidence_card_count": len(cards),
        "direct_card_count": len(direct),
        "scoped_to_current_run": scope is not None,
        "cards_skipped_out_of_scope": skipped_out_of_scope,
        "comprehensive_report_path": report_rel,
        "established_evidence": established_evidence[:20],
        "sample_highlights": sample_highlights[:16],
        "indirect_leads": [r.get("title") for r in records[:15] if r.get("title")],
        "unknowns": [
            "Which claims are supported by read full text and SI rather than abstract metadata?",
            "Which experimental controls distinguish core-shell/site-specific mechanism from correlation?",
            "Which synthesis parameters and characterization locators require Supporting Information (SI) verification?",
        ],
        "research_gaps": [
            f"Full-text synthesis completed over {len(direct)} direct fulltext cards out of {len(records)} whitelist candidates.",
            "Explicit sample-bound characterization (TEM/STEM-EDS/XPS/TA) and discriminating control experiments are required before final manuscript claims.",
        ],
        "next_actions": [
            f"Open {report_rel} to review the full page-anchored evidence matrix and cross-paper synthesis.",
            "Capture any remaining paywalled PDFs or Supporting Information (SI) via the Batch Download queue and click Continue.",
        ],
    }
    target = out_dir / "deep-research-synthesis.json"
    target.write_text(json.dumps(synthesis, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "skill": "deep-research",
        "synthesis": str(target.relative_to(root)).replace("\\", "/"),
        "report": report_rel,
        **synthesis,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
