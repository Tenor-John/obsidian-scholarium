#!/usr/bin/env python3
"""Build a read-only cross-pipeline evidence index (v1) from Pipeline v3 state files."""
from __future__ import annotations

import argparse
import hashlib
import os
import tempfile
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

DEFAULT_RUN_HISTORY_DIR = (
    (Path(__file__).resolve().parents[3] / "bridge" if not __file__.startswith("<") else Path.cwd())
    / "runtime" / "run-history" / "pipelines"
)


def norm_doi(value: str | None) -> str:
    s = str(value or "").strip().lower()
    s = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", s)
    s = re.sub(r"^doi:\s*", "", s)
    return s.strip()


def norm_oa(value: str | None) -> str:
    s = str(value or "").strip()
    m = re.search(r"(W\d+)$", s, re.I)
    return m.group(1).upper() if m else ""


def norm_title(value: str | None) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", str(value or "").lower())).strip()


def norm_path(value: str | None) -> str:
    return str(value or "").replace("\\", "/").strip()


def paper_key_for_record(rec: dict) -> tuple[str, str]:
    doi = norm_doi(rec.get("doi"))
    if doi:
        return f"doi:{doi}", "doi_exact"
    oa = norm_oa(rec.get("openalex_id") or rec.get("id"))
    if oa:
        return f"oa:{oa}", "openalex_id"
    nt = norm_title(rec.get("title"))
    h = hashlib.sha1(nt.encode("utf-8")).hexdigest()[:12]
    return f"title:{h}", "title_hash"


def infer_architecture(label: str, aliases: list[str], text_blob: str = "") -> str:
    combined = " ".join([label, *aliases, text_blob]).lower()
    if re.search(r"@|core[- ]?shell|yolk[- ]?shell|encapsulated|coated with|核壳|蛋黄壳|包覆", combined):
        if re.search(r"au[- ]?pd|bimetallic|alloys?", combined):
            return "core-shell-bimetallic"
        return "core-shell"
    if re.search(r"embedded|嵌入", combined):
        return "embedded"
    if re.search(r"physical(?:ly)? mix|admixed|blended|物理混合", combined):
        return "mixture"
    if re.search(r"\bau/ceo2\b|supported on|deposited on|loaded on|decorated|modified|anchored|nanofiber|aerosol|负载|修饰|沉积", combined):
        return "supported"
    if re.search(r"^(?:au\s*nps?|gold nanoparticles?|ceo2|ceria|pure\s+ceo2)\b", label.strip().lower()):
        return "single-component"
    return "unknown"


_COND_PATTERNS = [
    ("wavelength", re.compile(r"(?:λ\s*[>=<~]*\s*\d{3,4}\s*nm|\b\d{3,4}\s*nm\b|visible[- ]light|UV[- ]?vis|AM\s*1\.5G|monochromatic)", re.I)),
    ("light_source", re.compile(r"(?:\b\d+\s*W\s*(?:Xe|xenon|LED|mercury|laser)|Xe\s*lamp|solar\s*simulator)", re.I)),
    ("temperature", re.compile(r"\b\d+(?:\.\d+)?\s*(?:\u00b0\s*C\b|\u2103(?!\w))|\broom\s*temperature\b|\b\d+\s*K\b", re.I)),
    ("duration", re.compile(r"(?<![-−^])\b\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?|min|mins|minutes?)\b(?![-−]\d)", re.I)),
    ("bias_potential", re.compile(r"[-−]?\d+(?:\.\d+)?\s*V\b(?:\s*vs\.?\s*(?:RHE|SCE|Ag/AgCl))?", re.I)),
    ("electrolyte_or_sacrificial", re.compile(r"(?:Na2SO4|Na2SO3|Na2S|KOH|H2SO4|MeOH|methanol|TEOA|benzyl\s*alcohol|CO2)", re.I)),
]

_UNIT_PATTERNS = re.compile(
    r"(?:\b\d+(?:\.\d+)?\s*(?:μmol|umol|mmol|mol)\s*(?:g|mg|cm|h|hr|L|−1|-1|\^[-−]?\d|/)+|\bTOF\b[^,;.]*|\bAQY\b[^,;.]*|\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*(?:μA|mA)\s*cm[-−]?2)",
    re.I,
)


def extract_conditions_and_units(text: str) -> tuple[dict[str, list[str]], list[str], str]:
    conds: dict[str, list[str]] = {}
    for key, pat in _COND_PATTERNS:
        hits = list(dict.fromkeys(m.group(0).strip() for m in pat.finditer(text)))
        if hits:
            conds[key] = hits[:4]
    units = list(dict.fromkeys(m.group(0).strip() for m in _UNIT_PATTERNS.finditer(text)))[:6]
    norm_basis = "unknown"
    if re.search(r"per\s+Au|by\s+Au\s+mass|normalized\s+to\s+Au|按\s*Au", text, re.I):
        norm_basis = "per_Au"
    elif re.search(r"g[-−]?1\s*h[-−]?1|mg[-−]?1\s*h[-−]?1|per\s+gram\s+of\s+catalyst", text, re.I):
        norm_basis = "per_total_catalyst_mass"
    elif re.search(r"cm[-−]?2", text, re.I):
        norm_basis = "per_geometric_area"
    return conds, units, norm_basis


def verify_jump_target(vault_root: Path, source_path: str, locator: str, quote: str) -> dict:
    rel = norm_path(source_path)
    full = (vault_root / rel) if rel else None
    exists = bool(full and full.exists() and full.is_file())
    ext = full.suffix.lower() if full else ""
    anchor_kind = "none"
    anchor_valid = False
    anchor_detail = ""
    if not exists:
        return {
            "file_exists": False,
            "file_type": ext.lstrip(".") or "missing",
            "anchor_kind": "missing_file",
            "anchor_valid": False,
            "anchor_detail": f"文件不存在: {rel}",
        }
    if ext == ".pdf":
        m = re.search(r"\[p(\d+)\]", str(locator or ""))
        if m:
            anchor_kind = "pdf_page"
            page_num = int(m.group(1))
            anchor_valid = page_num >= 1
            anchor_detail = f"可打开 PDF 并定位至第 {page_num} 页"
        else:
            anchor_kind = "pdf_file_only"
            anchor_valid = False
            anchor_detail = "PDF 存在，但缺少 [pN] 页码锚点"
    elif ext == ".md":
        m = re.search(r"\[pWebClip-(\d+)\](?:\[([^\]]+)\])?", str(locator or ""))
        anchor_kind = "webclip_block" if m else "markdown_file_only"
        try:
            content = full.read_text(encoding="utf-8", errors="ignore")
            q_clean = re.sub(r"\s+", " ", str(quote or "")).strip().lower()
            c_clean = re.sub(r"\s+", " ", content).lower()
            if q_clean and len(q_clean) >= 12 and q_clean[:40] in c_clean:
                anchor_valid = True
                anchor_detail = "WebClip 文件存在，且引文文本可在原文中精确搜索定位"
            elif m:
                anchor_valid = False
                anchor_detail = f"WebClip 文件存在，但 {m.group(0)} 为伪页码索引且引文前缀未精确命中"
            else:
                anchor_detail = "Markdown 文件存在，但缺少段落锚点"
        except Exception as exc:
            anchor_detail = f"读取失败: {exc}"
    return {
        "file_exists": exists,
        "file_type": ext.lstrip("."),
        "anchor_kind": anchor_kind,
        "anchor_valid": anchor_valid,
        "anchor_detail": anchor_detail,
    }


def load_evidence_cards(vault_root: Path) -> dict[str, dict]:
    by_path: dict[str, dict] = {}
    cards_dir = vault_root / "literature" / "evidence-cards"
    if not cards_dir.exists():
        return by_path
    for f in sorted(cards_dir.glob("*.json")):
        try:
            card = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        sp = norm_path(card.get("source_path"))
        if sp:
            by_path[sp] = card
            by_path[Path(sp).name] = card
    return by_path


def build_index(vault_root: Path, run_history_dir: Path, run_ids: list[str] | None = None, *, current_vault_only: bool = False) -> dict:
    cards_by_path = load_evidence_cards(vault_root)
    state_files = sorted(run_history_dir.glob("*.state.json"), key=lambda p: p.stat().st_mtime)
    if run_ids:
        wanted = set(run_ids)
        state_files = [p for p in state_files if any(p.name.startswith(w) for w in wanted)]

    papers: dict[str, dict] = {}
    samples: dict[str, dict] = {}
    evidences: list[dict] = []
    search_scopes: dict[str, dict] = {}
    unmapped_paths: list[dict] = []

    skipped_runs = []
    for sf in state_files:
        try:
            raw = json.loads(sf.read_text(encoding="utf-8-sig"))
            v3 = raw.get("v3") or (raw.get("state") or {}).get("v3") or {}
            if not isinstance(v3.get("steps"), dict):
                raise ValueError("missing Pipeline v3 steps")
        except (OSError, ValueError, AttributeError, TypeError):
            skipped_runs.append({"file": sf.name, "reason": "invalid_pipeline_state"})
            continue
        run_id = str(v3.get("runId") or sf.name.replace(".state.json", ""))
        meta_file = sf.with_name(f"{run_id}.json")
        run_meta_disk = {}
        if meta_file.exists():
            try:
                run_meta_disk = json.loads(meta_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        if current_vault_only:
            workspace = run_meta_disk.get("workspace")
            if not isinstance(workspace, str) or not Path(workspace).is_absolute():
                skipped_runs.append({"file": sf.name, "reason": "workspace_unknown"})
                continue
            if Path(workspace).resolve() != vault_root.resolve():
                continue
        v3_meta = v3.get("meta") or {}
        form = v3_meta.get("form") or {}
        steps = v3.get("steps") or {}

        search_query = str((steps.get("search.build") or {}).get("output") or "")
        dedupe_records = ((steps.get("refs.dedupe") or {}).get("output") or {}).get("records") or []
        dl_out = (steps.get("download") or {}).get("output") or {}
        dl_attempts = dl_out.get("attempts") or []
        ext_step = steps.get("extract.samples") or {}
        val_step = steps.get("validate.fulltext") or {}
        ext_papers = (ext_step.get("output") or {}).get("papers") or []
        val_papers = (val_step.get("output") or {}).get("papers") or []

        search_scopes[run_id] = {
            "run_id": run_id,
            "parent_run_id": run_meta_disk.get("parentRunId"),
            "started_at": run_meta_disk.get("startedAt"),
            "topic": form.get("topic") or run_meta_disk.get("title") or "",
            "query": search_query,
            "search_audits": v3_meta.get("searchAudits") or [],
            "deduped_count": len(dedupe_records),
            "downloaded_pdfs": len(dl_out.get("pdfPaths") or []),
            "downloaded_fulltexts": len(dl_out.get("fulltextPaths") or []),
            "extract_status": ext_step.get("status") or "not_run",
            "validate_status": val_step.get("status") or "not_run",
            "step_statuses": {k: v.get("status") for k, v in steps.items()},
        }

        # Lookup maps within this run for resolving source_path -> Paper identity
        path_to_paper_key: dict[str, tuple[str, str]] = {}
        doi_to_paper_key: dict[str, str] = {}
        title_tokens_list: list[tuple[str, set[str]]] = []

        for rec in dedupe_records:
            if not isinstance(rec, dict):
                continue
            pkey, pk_kind = paper_key_for_record(rec)
            doi = norm_doi(rec.get("doi"))
            oa = norm_oa(rec.get("openalex_id") or rec.get("id"))
            if pkey not in papers:
                papers[pkey] = {
                    "paper_key": pkey,
                    "identity_kind": pk_kind,
                    "doi": doi,
                    "openalex_id": oa,
                    "title": str(rec.get("title") or "").strip(),
                    "year": rec.get("year"),
                    "journal": str(rec.get("venue") or rec.get("journal") or "").strip(),
                    "whitelist_status": rec.get("whitelist_status") or "",
                    "whitelist_tier": rec.get("whitelist_tier") or "",
                    "source_paths": [],
                    "runs": {},
                }
            if doi:
                doi_to_paper_key[doi] = pkey
            toks = set(re.findall(r"[a-z0-9]{5,}", str(rec.get("title") or "").lower()))
            if len(toks) >= 3:
                title_tokens_list.append((pkey, toks))
            papers[pkey]["runs"].setdefault(run_id, {
                "run_id": run_id,
                "in_deduped_pool": True,
                "acquisition_status": "abstract_only",
                "source_path": "",
                "extract_status": ext_step.get("status") or "not_run",
                "validate_status": val_step.get("status") or "not_run",
                "status": "not_validated",
                "structure_status": "not_validated",
                "procedure_status": "not_checked",
                "visual_status": "not_applicable",
                "target_sample_id": "",
                "reason": "",
                "limitations": [],
                "sample_keys": [],
            })

        # Map download attempts -> paper_key & source_path
        for att in dl_attempts:
            if not isinstance(att, dict):
                continue
            sp = norm_path(att.get("path"))
            att_doi = norm_doi(att.get("doi"))
            pkey = doi_to_paper_key.get(att_doi) if att_doi else None
            if not pkey and att.get("title"):
                pkey, _ = paper_key_for_record(att)
            if sp and pkey and pkey in papers:
                path_to_paper_key[sp] = (pkey, "attempt_doi_match")
                if sp not in papers[pkey]["source_paths"]:
                    papers[pkey]["source_paths"].append(sp)
                if att.get("status") == "downloaded":
                    run_entry = papers[pkey]["runs"][run_id]
                    run_entry["source_path"] = sp
                    run_entry["acquisition_status"] = "webclip" if sp.lower().endswith(".md") else "pdf"

        # Also map pdfPaths / fulltextPaths via cards or title tokens
        all_run_paths = [norm_path(p) for p in (dl_out.get("pdfPaths") or []) + (dl_out.get("fulltextPaths") or []) if p]
        for sp in all_run_paths:
            if sp in path_to_paper_key:
                continue
            card = cards_by_path.get(sp) or cards_by_path.get(Path(sp).name) or {}
            c_doi = norm_doi(card.get("doi"))
            if c_doi and c_doi in doi_to_paper_key:
                pkey = doi_to_paper_key[c_doi]
                path_to_paper_key[sp] = (pkey, "card_doi_match")
            else:
                sp_low = sp.lower()
                matched_pk = None
                for cand_pk, toks in title_tokens_list:
                    if sum(1 for t in toks if t in sp_low) >= 3:
                        matched_pk = cand_pk
                        break
                if matched_pk:
                    path_to_paper_key[sp] = (matched_pk, "title_token_match")
                else:
                    # e.g. 2503.22433.pdf / arXiv file not matched by DOI
                    c_title = str(card.get("title") or Path(sp).stem)
                    h = hashlib.sha1(sp.encode("utf-8")).hexdigest()[:12]
                    pkey = f"path:{h}"
                    if pkey not in papers:
                        papers[pkey] = {
                            "paper_key": pkey,
                            "identity_kind": "source_path_fallback",
                            "doi": c_doi,
                            "openalex_id": "",
                            "title": c_title,
                            "year": None,
                            "journal": "",
                            "whitelist_status": "",
                            "whitelist_tier": "",
                            "source_paths": [sp],
                            "runs": {},
                        }
                    path_to_paper_key[sp] = (pkey, "source_path_fallback")
            pkey = path_to_paper_key[sp][0]
            if sp not in papers[pkey]["source_paths"]:
                papers[pkey]["source_paths"].append(sp)
            papers[pkey]["runs"].setdefault(run_id, {
                "run_id": run_id,
                "in_deduped_pool": False,
                "acquisition_status": "webclip" if sp.lower().endswith(".md") else "pdf",
                "source_path": sp,
                "extract_status": ext_step.get("status") or "not_run",
                "validate_status": val_step.get("status") or "not_run",
                "status": "not_validated",
                "structure_status": "not_validated",
                "procedure_status": "not_checked",
                "visual_status": "not_applicable",
                "target_sample_id": "",
                "reason": "",
                "limitations": [],
                "sample_keys": [],
            })
            papers[pkey]["runs"][run_id]["source_path"] = sp
            papers[pkey]["runs"][run_id]["acquisition_status"] = "webclip" if sp.lower().endswith(".md") else "pdf"

        # Merge extract.samples and validate.fulltext per paper in this run
        ext_by_sp = {norm_path(ep.get("source_path")): ep for ep in ext_papers if isinstance(ep, dict)}
        for vp in val_papers:
            if not isinstance(vp, dict):
                continue
            sp = norm_path(vp.get("source_path"))
            ep = ext_by_sp.get(sp) or {}
            if sp in path_to_paper_key:
                pkey, map_method = path_to_paper_key[sp]
            else:
                h = hashlib.sha1(sp.encode("utf-8")).hexdigest()[:12]
                pkey, map_method = f"path:{h}", "unmapped_source_path"
                unmapped_paths.append({"run_id": run_id, "source_path": sp})
                papers.setdefault(pkey, {
                    "paper_key": pkey,
                    "identity_kind": "unmapped_source_path",
                    "doi": "",
                    "openalex_id": "",
                    "title": Path(sp).stem,
                    "year": None,
                    "journal": "",
                    "whitelist_status": "",
                    "whitelist_tier": "",
                    "source_paths": [sp],
                    "runs": {},
                })
            run_entry = papers[pkey]["runs"].setdefault(run_id, {
                "run_id": run_id,
                "in_deduped_pool": False,
                "acquisition_status": "webclip" if sp.lower().endswith(".md") else "pdf",
                "source_path": sp,
                "extract_status": ext_step.get("status") or "not_run",
                "validate_status": val_step.get("status") or "not_run",
                "sample_keys": [],
            })
            run_entry.update({
                "source_path": sp,
                "mapping_method": map_method,
                "acquisition_status": "webclip" if sp.lower().endswith(".md") else "pdf",
                "extract_status": ext_step.get("status") or "not_run",
                "validate_status": val_step.get("status") or "not_run",
                "status": vp.get("status") or "needs_manual_review",
                "structure_status": vp.get("structure_status") or "manual_review",
                "procedure_status": vp.get("procedure_status") or "not_checked",
                "visual_status": vp.get("visual_status") or "not_applicable",
                "target_sample_id": str(vp.get("target_sample_id") or ""),
                "reason": str(vp.get("reason") or ""),
                "limitations": vp.get("limitations") or ep.get("limitations") or [],
            })

            # Per-run sample records (never stitched across runs!)
            raw_samples = vp.get("samples") or ep.get("samples") or []
            sample_id_to_key: dict[str, str] = {}
            all_ev_groups = [
                ("structure", vp.get("structure_evidence") or ep.get("text_evidence") or []),
                ("procedure", vp.get("procedure_evidence") or ep.get("procedure_evidence") or []),
                ("figure", vp.get("figure_evidence") or ep.get("visual_evidence") or []),
                ("contradiction", vp.get("contradiction_evidence") or ep.get("contradiction_evidence") or []),
            ]
            for s in raw_samples:
                if not isinstance(s, dict):
                    continue
                sid = str(s.get("sample_id") or "").strip()
                if not sid:
                    continue
                skey = f"{run_id}::{pkey}::{sid}"
                sample_id_to_key[sid] = skey
                s_ev_text = " ".join(
                    str(ev.get("claim") or ev.get("observation") or "") + " " + str(ev.get("quote") or "")
                    for _, ev_list in all_ev_groups
                    for ev in ev_list
                    if isinstance(ev, dict) and str(ev.get("sample_id") or "") == sid
                )
                arch = infer_architecture(
                    str(s.get("label") or ""),
                    [str(a) for a in (s.get("aliases") or [])],
                    s_ev_text,
                )
                samples[skey] = {
                    "sample_key": skey,
                    "run_id": run_id,
                    "paper_key": pkey,
                    "source_path": sp,
                    "sample_id": sid,
                    "label": str(s.get("label") or sid),
                    "aliases": [str(a) for a in (s.get("aliases") or [])],
                    "is_target_sample": sid == run_entry["target_sample_id"],
                    "architecture_type": arch,
                    "run_verdict_status": run_entry["status"],
                    "run_structure_status": run_entry["structure_status"],
                    "sample_relations": [
                        rel for rel in (vp.get("sample_relations") or ep.get("sample_relations") or [])
                        if isinstance(rel, dict) and (rel.get("from_sample_id") == sid or rel.get("to_sample_id") == sid)
                    ],
                    "evidence_uids": [],
                }
                if skey not in run_entry["sample_keys"]:
                    run_entry["sample_keys"].append(skey)

            # Evidence records (strictly bound to sample_key or paper-level null)
            for kind, ev_list in all_ev_groups:
                for idx, ev in enumerate(ev_list, 1):
                    if not isinstance(ev, dict):
                        continue
                    sid = str(ev.get("sample_id") or "").strip()
                    skey = sample_id_to_key.get(sid) if sid else None
                    claim_text = str(ev.get("claim") or ev.get("observation") or "").strip()
                    quote_text = str(ev.get("quote") or ev.get("caption_quote") or "").strip()
                    locator = str(ev.get("locator") or "").strip()
                    conds, units, norm_basis = extract_conditions_and_units(f"{claim_text} {quote_text}")
                    ev_uid = f"{run_id}::{pkey}::{kind}::{ev.get('evidence_id') or idx}"
                    jump = verify_jump_target(vault_root, sp, locator, quote_text)
                    evidences.append({
                        "evidence_uid": ev_uid,
                        "run_id": run_id,
                        "paper_key": pkey,
                        "source_path": sp,
                        "sample_key": skey,
                        "sample_id": sid or None,
                        "binding_level": "sample" if skey else "paper_unbound",
                        "kind": kind,
                        "constraint_id": str(ev.get("constraint_id") or ""),
                        "claim": claim_text,
                        "quote": quote_text,
                        "locator": locator,
                        "conditions": conds,
                        "units": units,
                        "normalization_basis": norm_basis,
                        "jump_check": jump,
                    })
                    if skey and skey in samples:
                        samples[skey]["evidence_uids"].append(ev_uid)

    return {
        "schema_version": "evidence-index/1.0",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "vault_root": str(vault_root),
        "run_ids": list(search_scopes.keys()),
        "stats": {
            "total_papers": len(papers),
            "total_samples": len(samples),
            "total_evidences": len(evidences),
            "total_runs": len(search_scopes),
            "unmapped_source_paths": len(unmapped_paths),
        },
        "search_scopes": search_scopes,
        "papers": papers,
        "samples": samples,
        "evidences": evidences,
        "unmapped_paths": unmapped_paths,
        "skipped_runs": skipped_runs,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("vault", type=Path)
    parser.add_argument("run_ids", nargs="*")
    parser.add_argument("--history-dir", type=Path, default=DEFAULT_RUN_HISTORY_DIR)
    parser.add_argument("--current-vault-only", action="store_true")
    args = parser.parse_args()
    vault_root = args.vault.resolve()
    if not vault_root.is_dir() or not args.history_dir.is_dir():
        parser.error("Vault or Pipeline history directory does not exist")
    index = build_index(vault_root, args.history_dir, args.run_ids or None,
                        current_vault_only=args.current_vault_only)
    if not index["run_ids"]:
        parser.error("No readable Pipeline v3 runs for this Vault; existing index kept")
    out_file = vault_root / "literature" / "evidence-index.json"
    out_file.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile("w", dir=out_file.parent, encoding="utf-8", delete=False) as temp:
            temp_path = Path(temp.name)
            json.dump(index, temp, ensure_ascii=False, indent=2)
        os.replace(temp_path, out_file)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
    print(json.dumps({"ok": True, "stats": index["stats"], "skipped_runs": index["skipped_runs"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
