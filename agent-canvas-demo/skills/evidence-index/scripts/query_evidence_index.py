#!/usr/bin/env python3
"""Deterministic Q1-Q4 query engine over literature/evidence-index.json (no LLM calls)."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def q1_sample_evidence(index: dict, keyword: str = "", run_id: str | None = None) -> dict:
    """Q1: Sample-isolated evidence lookup. Never stitches evidence across samples."""
    kw = keyword.strip().lower()
    samples_out = []
    paper_level_unbound = []
    ev_by_uid = {e["evidence_uid"]: e for e in index.get("evidences", [])}

    for skey, sample in index.get("samples", {}).items():
        if run_id and sample["run_id"] != run_id:
            continue
        evs = [ev_by_uid[uid] for uid in sample.get("evidence_uids", []) if uid in ev_by_uid]
        if kw:
            hay = " ".join([sample.get("label", ""), *sample.get("aliases", []), *(e["claim"] + " " + e["quote"] for e in evs)]).lower()
            if kw not in hay:
                continue
        paper = index["papers"].get(sample["paper_key"], {})
        samples_out.append({
            "sample_key": skey,
            "run_id": sample["run_id"],
            "paper_key": sample["paper_key"],
            "paper_title": paper.get("title", ""),
            "doi": paper.get("doi", ""),
            "sample_id": sample["sample_id"],
            "label": sample["label"],
            "architecture_type": sample["architecture_type"],
            "run_verdict_status": sample["run_verdict_status"],
            "evidence_count": len(evs),
            "evidences": [
                {
                    "evidence_uid": e["evidence_uid"],
                    "kind": e["kind"],
                    "constraint_id": e["constraint_id"],
                    "claim": e["claim"],
                    "locator": e["locator"],
                    "quote": e["quote"][:220],
                    "jump_check": e["jump_check"],
                }
                for e in evs
            ],
        })

    for e in index.get("evidences", []):
        if run_id and e["run_id"] != run_id:
            continue
        if e["binding_level"] != "paper_unbound":
            continue
        if kw and kw not in (e["claim"] + " " + e["quote"]).lower():
            continue
        paper_level_unbound.append({
            "evidence_uid": e["evidence_uid"],
            "paper_key": e["paper_key"],
            "run_id": e["run_id"],
            "claim": e["claim"],
            "locator": e["locator"],
            "quote": e["quote"][:220],
        })

    all_evs = [e for e in index.get("evidences", []) if not run_id or e["run_id"] == run_id]
    bound_count = sum(1 for e in all_evs if e.get("binding_level") == "sample")
    return {
        "query": "Q1_sample_evidence",
        "keyword": keyword,
        "run_filter": run_id,
        "matched_samples": len(samples_out),
        "paper_level_unbound_count": len(paper_level_unbound),
        "binding_rate": f"{bound_count}/{len(all_evs)}" if all_evs else "0/0",
        "samples": samples_out,
        "paper_level_unbound": paper_level_unbound[:20],
    }


def q2_cross_run_history(index: dict, doi_or_key: str = "") -> dict:
    """Q2: Cross-run paper identity & verdict history without silent overwrite."""
    needle = doi_or_key.strip().lower()
    multi_run_papers = []
    status_changed = []
    by_identity_kind: dict[str, int] = {}

    for pkey, p in index.get("papers", {}).items():
        if needle and needle not in pkey.lower() and needle not in p.get("title", "").lower():
            continue
        runs = p.get("runs", {})
        if len(runs) < 2 and not needle:
            continue
        id_kind = p.get("identity_kind") or "unknown"
        by_identity_kind[id_kind] = by_identity_kind.get(id_kind, 0) + 1
        ordered = [runs[rid] for rid in index.get("run_ids", []) if rid in runs]
        statuses = [r.get("status") for r in ordered]
        struct_statuses = [r.get("structure_status") for r in ordered]
        changed = len(set(struct_statuses)) > 1 or len(set(statuses)) > 1
        entry = {
            "paper_key": pkey,
            "identity_kind": id_kind,
            "doi": p.get("doi", ""),
            "title": p.get("title", ""),
            "run_count": len(ordered),
            "status_changed": changed,
            "history": [
                {
                    "run_id": r["run_id"],
                    "acquisition_status": r.get("acquisition_status"),
                    "mapping_method": r.get("mapping_method", ""),
                    "extract_status": r.get("extract_status"),
                    "validate_status": r.get("validate_status"),
                    "status": r.get("status"),
                    "structure_status": r.get("structure_status"),
                    "sample_count": len(r.get("sample_keys", [])),
                    "target_sample_id": r.get("target_sample_id"),
                    "source_path": r.get("source_path"),
                    "reason": r.get("reason", "")[:220],
                }
                for r in ordered
            ],
        }
        multi_run_papers.append(entry)
        if changed:
            status_changed.append(entry)

    return {
        "query": "Q2_cross_run_history",
        "filter": doi_or_key,
        "multi_run_paper_count": len(multi_run_papers),
        "identity_kind_breakdown": by_identity_kind,
        "status_changed_count": len(status_changed),
        "papers": multi_run_papers,
    }


def _measurement_completeness(ev: dict) -> dict:
    conds = ev.get("conditions") or {}
    units = ev.get("units") or []
    norm = ev.get("normalization_basis") or "unknown"
    has_cond = bool(conds)
    has_unit = bool(units)
    has_norm = norm != "unknown"
    missing = []
    if not has_cond:
        missing.append("反应条件缺失")
    if not has_unit:
        missing.append("定量活性单位缺失")
    if not has_norm:
        missing.append("归一化基准未说明")
    return {
        "evidence_uid": ev.get("evidence_uid"),
        "locator": ev.get("locator", ""),
        "conditions": conds,
        "units": units,
        "normalization_basis": norm,
        "is_single_measurement_complete": has_cond and has_unit and has_norm,
        "missing_fields": missing,
    }


def compare_measurement_pair(m1: dict, m2: dict, arch1: str = "core-shell", arch2: str = "supported") -> dict:
    """Compare two concrete measurement records rather than pooled sample fields."""
    if arch1 == "unknown" or arch2 == "unknown":
        return {"status": "构型无法确认", "reasons": ["存在构型未知样品，不能进行核壳 vs 负载对比"]}
    reasons = []
    if not m1.get("is_single_measurement_complete"):
        reasons.append(f"左侧测量({m1.get('locator')})字段缺失: {'、'.join(m1.get('missing_fields') or [])}")
    if not m2.get("is_single_measurement_complete"):
        reasons.append(f"右侧测量({m2.get('locator')})字段缺失: {'、'.join(m2.get('missing_fields') or [])}")
    if reasons:
        return {"status": "字段缺失", "reasons": reasons}

    conflicts = []
    c1, c2 = m1.get("conditions") or {}, m2.get("conditions") or {}
    for key in ("electrolyte_or_sacrificial", "wavelength", "light_source", "temperature"):
        v1 = {x.lower() for x in c1.get(key, [])}
        v2 = {x.lower() for x in c2.get(key, [])}
        if v1 and v2 and not (v1 & v2):
            conflicts.append(f"{key} 不一致 ({sorted(v1)} vs {sorted(v2)})")
    if m1.get("normalization_basis") != m2.get("normalization_basis"):
        conflicts.append(f"归一化基准不一致 ({m1.get('normalization_basis')} vs {m2.get('normalization_basis')})")
    if conflicts:
        return {"status": "条件明确不一致", "reasons": conflicts}
    return {"status": "检测到条件、单位和归一化信息，待配对核实", "reasons": ["单条测量字段完整且无显式冲突，仍需人工确认底物与实验细节"]}


def q3_architecture_comparison(index: dict, run_id: str | None = None) -> dict:
    """Q3: Separate architecture_type from structure_status; evaluate per-measurement completeness."""
    ev_by_uid = {e["evidence_uid"]: e for e in index.get("evidences", [])}
    core_shell = []
    supported = []
    embedded = []
    unknown_arch = []

    for skey, s in index.get("samples", {}).items():
        if run_id and s["run_id"] != run_id:
            continue
        arch = s.get("architecture_type", "unknown")
        if arch not in ("core-shell", "supported", "embedded", "unknown"):
            continue
        evs = [ev_by_uid[uid] for uid in s.get("evidence_uids", []) if uid in ev_by_uid]
        measurements = [_measurement_completeness(e) for e in evs]
        complete_measurements = [m for m in measurements if m["is_single_measurement_complete"]]

        if arch == "unknown":
            comp_status = "构型无法确认"
            comp_notes = "样品命名与引文中未明确核壳/负载/嵌入构型"
        elif complete_measurements:
            comp_status = "检测到条件、单位和归一化信息，待配对核实"
            comp_notes = f"共 {len(complete_measurements)}/{len(measurements)} 条单条测量同时含条件、单位和归一化基准（未跨测量拼凑），待与对照样品逐对核实"
        else:
            comp_status = "字段缺失"
            comp_notes = "不存在单条测量同时具备反应条件、定量活性单位与归一化基准（严禁将分散在不同引文里的条件与单位拼凑为完整测量）"

        paper = index["papers"].get(s["paper_key"], {})
        item = {
            "sample_key": skey,
            "run_id": s["run_id"],
            "paper_title": paper.get("title", ""),
            "doi": paper.get("doi", ""),
            "sample_id": s["sample_id"],
            "label": s["label"],
            "architecture_type": arch,
            "run_verdict_status": s["run_verdict_status"],
            "measurement_count": len(measurements),
            "complete_measurement_count": len(complete_measurements),
            "measurements": measurements,
            "comparability_status": comp_status,
            "comparability_notes": comp_notes,
            "locators": [e["locator"] for e in evs if e.get("locator")][:5],
        }
        if arch == "core-shell":
            core_shell.append(item)
        elif arch == "supported":
            supported.append(item)
        elif arch == "embedded":
            embedded.append(item)
        else:
            unknown_arch.append(item)

    return {
        "query": "Q3_architecture_comparison",
        "run_filter": run_id,
        "core_shell_count": len(core_shell),
        "supported_count": len(supported),
        "embedded_count": len(embedded),
        "unknown_arch_count": len(unknown_arch),
        "core_shell_samples": core_shell,
        "supported_samples": supported,
        "embedded_samples": embedded,
        "unknown_arch_samples": unknown_arch,
    }


def q4_scope_and_gaps(index: dict, domain_terms: list[str] | None = None) -> dict:
    """Q4: Judge coverage from executed searchAudits and separate text hits from verified evidence."""
    terms = domain_terms or ["electrocatal", "oer", "orr", "co2rr", "overpotential", "电催化"]
    scopes_report = []
    evidences = index.get("evidences", [])
    papers = index.get("papers", {})

    for rid, sc in index.get("search_scopes", {}).items():
        audits = sc.get("search_audits") or []
        executed_queries = [
            str(a.get("query") or "")
            for a in audits
            if isinstance(a, dict) and a.get("executor_completed") is True and a.get("query")
        ]
        plan_query = str(sc.get("query") or "")
        audit_covered = any(any(t.lower() in q.lower() for t in terms) for q in executed_queries)
        plan_covered = any(t.lower() in plan_query.lower() for t in terms)
        # Prefer executed searchAudits; fall back to plan_query only if no audits recorded
        effective_covered = audit_covered if executed_queries else plan_covered

        has_validation = sc.get("validate_status") == "ok" and any(
            rid in p.get("runs", {}) and p["runs"][rid].get("validate_status") == "ok"
            for p in papers.values()
        )
        run_evs = [e for e in evidences if e["run_id"] == rid]
        text_hits = [
            e for e in run_evs
            if any(t.lower() in (e["claim"] + " " + e["quote"]).lower() for t in terms)
        ]
        verified_supporting = [
            e for e in text_hits
            if e.get("kind") != "contradiction"
            and (papers.get(e["paper_key"], {}).get("runs", {}).get(rid, {}).get("status") in ("structure_verified", "partially_verified"))
        ]

        if not effective_covered:
            gap_state = "检索式未覆盖"
        elif not has_validation:
            gap_state = "尚未全文核验"
        elif not verified_supporting:
            gap_state = "已核验范围内未发现符合条件的证据"
        else:
            gap_state = "已核验范围内存在支持性证据"

        scopes_report.append({
            "run_id": rid,
            "topic": sc.get("topic"),
            "executed_audit_count": len(executed_queries),
            "plan_keyword_hit": plan_covered,
            "audit_keyword_hit": audit_covered,
            "deduped_count": sc.get("deduped_count"),
            "downloaded_pdfs": sc.get("downloaded_pdfs"),
            "downloaded_fulltexts": sc.get("downloaded_fulltexts"),
            "extract_status": sc.get("extract_status"),
            "validate_status": sc.get("validate_status"),
            "evidence_text_keyword_hits": len(text_hits),
            "verified_supporting_evidence_count": len(verified_supporting),
            "gap_classification": gap_state,
        })

    return {
        "query": "Q4_scope_and_gaps",
        "target_terms": terms,
        "run_scopes": scopes_report,
        "caveat": "以上结论仅代表当前索引库中各批次实际执行的检索审计（searchAudits）与已核验全文的覆盖范围，不代表整个学术领域不存在相关研究。",
    }


def audit_jump_anomalies(index: dict) -> dict:
    """List prefix-unmatched WebClip evidences and 0-sample/encrypted PDF files explicitly."""
    evs = index.get("evidences", [])
    prefix_unmatched = [
        {
            "evidence_uid": e["evidence_uid"],
            "source_path": e["source_path"],
            "locator": e["locator"],
            "anchor_detail": e["jump_check"]["anchor_detail"],
            "quote_preview": e["quote"][:90],
        }
        for e in evs
        if e["jump_check"].get("file_type") == "md" and not e["jump_check"].get("anchor_valid")
    ]
    pdf_anomalies = []
    seen_pdfs = set()
    for pkey, p in index.get("papers", {}).items():
        for rid, r in p.get("runs", {}).items():
            sp = r.get("source_path") or ""
            if sp.lower().endswith(".pdf") and sp not in seen_pdfs:
                if len(r.get("sample_keys", [])) == 0 and r.get("validate_status") == "ok":
                    seen_pdfs.add(sp)
                    pdf_anomalies.append({
                        "paper_key": pkey,
                        "run_id": rid,
                        "source_path": sp,
                        "status": r.get("status"),
                        "reason": r.get("reason", "")[:160],
                    })
    return {
        "total_evidences": len(evs),
        "file_exists_count": sum(1 for e in evs if e["jump_check"]["file_exists"]),
        "webclip_total": sum(1 for e in evs if e["jump_check"]["file_type"] == "md"),
        "webclip_prefix_matched": sum(1 for e in evs if e["jump_check"]["file_type"] == "md" and e["jump_check"]["anchor_valid"]),
        "webclip_prefix_unmatched_count": len(prefix_unmatched),
        "webclip_prefix_unmatched": prefix_unmatched,
        "pdf_evidence_count": sum(1 for e in evs if e["jump_check"]["file_type"] == "pdf"),
        "pdf_file_anomalies": pdf_anomalies,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", default="literature/evidence-index.json")
    parser.add_argument("--query", choices=["q1", "q2", "q3", "q4", "anomalies", "all"], default="all")
    parser.add_argument("--keyword", default="")
    parser.add_argument("--run", default=None)
    args = parser.parse_args()

    index = json.loads(Path(args.index).read_text(encoding="utf-8"))
    out = {}
    if args.query in ("q1", "all"):
        out["q1"] = q1_sample_evidence(index, keyword=args.keyword, run_id=args.run)
    if args.query in ("q2", "all"):
        out["q2"] = q2_cross_run_history(index)
    if args.query in ("q3", "all"):
        out["q3"] = q3_architecture_comparison(index, run_id=args.run)
    if args.query in ("q4", "all"):
        out["q4"] = q4_scope_and_gaps(index)
    if args.query in ("anomalies", "all"):
        out["anomalies"] = audit_jump_anomalies(index)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
