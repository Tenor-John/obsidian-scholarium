#!/usr/bin/env python3
"""Expand seed records via OpenAlex forward and backward citation network with full reliability & status telemetry."""
from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

_SHARED_DIR = Path(__file__).resolve().parents[2] / "_shared"
if str(_SHARED_DIR) not in sys.path:
    sys.path.insert(0, str(_SHARED_DIR))
import retrieval_reliability as rr

_PRECISE_SCRIPT = Path(__file__).resolve().parents[2] / "nature-academic-search" / "scripts" / "search_openalex.py"


def load_search_mod():
    spec = importlib.util.spec_from_file_location("search_openalex_precise", _PRECISE_SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def seed_identifier(seed: dict) -> tuple[str, str]:
    oa = str(seed.get("openalex_id") or seed.get("id") or "").strip()
    oa_short = re.sub(r"^https?://openalex\.org/", "", oa, flags=re.I).strip()
    if re.match(r"^W\d+$", oa_short, flags=re.I):
        return oa_short.upper(), f"oa:{oa_short.upper()}"
    doi = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", str(seed.get("doi") or "").strip(), flags=re.I)
    doi = re.sub(r"^doi:\s*", "", doi, flags=re.I).strip().lower()
    if doi:
        return f"doi:{doi}", f"doi:{doi}"
    pmid = re.sub(r"\D+", "", str(seed.get("pmid") or "").strip())
    if pmid:
        return f"pmid:{pmid}", f"pmid:{pmid}"
    return "", ""


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    raw = sys.argv[2] if len(sys.argv) > 2 else ""
    payload, parse_err = rr.safe_load_json_payload(raw)
    if parse_err or payload is None:
        print(json.dumps({
            "skill": "citation-expansion",
            "provider": "openalex",
            "status": rr.STATUS_INVALID_QUERY,
            "executor_completed": False,
            "seed_count": 0,
            "valid_seed_count": 0,
            "references_raw": 0,
            "citations_raw": 0,
            "citation_unique": 0,
            "record_count": 0,
            "records": [],
            "provider_status": {},
            "provider_calls": [],
            "failures": [parse_err or "invalid input payload"],
            "error_details": [parse_err or "invalid input payload"],
            "error": parse_err or "invalid input payload",
            "run_at": datetime.now(timezone.utc).isoformat(),
        }, ensure_ascii=False, indent=2))
        return 0

    seeds_raw = payload.get("seeds") if isinstance(payload.get("seeds"), list) else (payload.get("seed_records") if isinstance(payload.get("seed_records"), list) else [])
    max_results = int(payload.get("max_results") or 80)

    # Fault injection dedicated to citation_fail
    inj_env = os.environ.get("SCHOLARIUM_FAULT_INJECT", "").strip()
    if inj_env == "citation_fail":
        print(json.dumps({
            "skill": "citation-expansion",
            "provider": "openalex",
            "status": rr.STATUS_PROVIDER_UNAVAILABLE,
            "executor_completed": False,
            "seed_count": len(seeds_raw),
            "valid_seed_count": 0,
            "references_raw": 0,
            "citations_raw": 0,
            "citation_unique": 0,
            "record_count": 0,
            "records": [],
            "provider_status": {"openalex": rr.STATUS_PROVIDER_UNAVAILABLE},
            "provider_calls": [],
            "failures": ["citation_fail injected"],
            "error_details": ["citation_fail injected"],
            "error": "citation expansion failed (injected)",
            "run_at": datetime.now(timezone.utc).isoformat(),
        }, ensure_ascii=False, indent=2))
        return 0

    mod = load_search_mod()
    oa_key = mod.resolve_secret(root, "openalex-api-key.txt", ["OPENALEX_API_KEY"])
    wl = mod.WhitelistChecker(root)

    provider_calls: list[dict] = []
    failures: list[str] = []
    seed_work_ids: list[tuple[str, str, list[str]]] = []
    seen_work_ids: set[str] = set()

    input_seeds = [s for s in seeds_raw[:10] if isinstance(s, dict)]
    seed_count = len(input_seeds)

    for s in input_seeds:
        sid, label = seed_identifier(s)
        if not sid:
            continue
        if sid.startswith("W"):
            if sid not in seen_work_ids:
                seen_work_ids.add(sid)
                seed_work_ids.append((sid, label, []))
        elif sid.startswith("doi:") or sid.startswith("pmid:"):
            flt = sid
            params = {"filter": flt, "select": "id,doi,referenced_works", "per-page": "1"}
            if oa_key:
                params["api_key"] = oa_key
            res, err = mod.fetch_json(
                f"https://api.openalex.org/works?{urlencode(params)}",
                attempts=2,
                timeout=20,
                provider="openalex",
                executed_query=f"seed_lookup:{flt}",
                has_key=bool(oa_key),
                extra_secrets=[oa_key] if oa_key else None,
                call_log=provider_calls,
            )
            if err:
                failures.append(f"seed_lookup({flt}): {err}")
            elif res and res.get("results"):
                w0 = res["results"][0]
                w_id = str(w0.get("id") or "").split("/")[-1].upper()
                refs = [str(rw).split("/")[-1].upper() for rw in (w0.get("referenced_works") or []) if str(rw).split("/")[-1].upper().startswith("W")]
                if w_id.startswith("W") and w_id not in seen_work_ids:
                    seen_work_ids.add(w_id)
                    seed_work_ids.append((w_id, label, refs))

    # Batch fetch referenced_works for W-id seeds that didn't come through DOI lookup
    direct_w_ids = [w_id for (w_id, _, refs) in seed_work_ids if not refs]
    if direct_w_ids:
        p_seed = {"filter": "openalex:" + "|".join(direct_w_ids[:8]), "select": "id,referenced_works", "per-page": str(min(8, len(direct_w_ids)))}
        if oa_key:
            p_seed["api_key"] = oa_key
        s_res, s_err = mod.fetch_json(
            f"https://api.openalex.org/works?{urlencode(p_seed)}",
            attempts=2,
            timeout=20,
            provider="openalex",
            executed_query=f"seed_refs:{'|'.join(direct_w_ids[:8])}",
            has_key=bool(oa_key),
            extra_secrets=[oa_key] if oa_key else None,
            call_log=provider_calls,
        )
        if s_err:
            failures.append(f"seed_refs_lookup: {s_err}")
        elif s_res and s_res.get("results"):
            refs_by_wid = {}
            for w in s_res["results"]:
                wid = str(w.get("id") or "").split("/")[-1].upper()
                refs_by_wid[wid] = [str(rw).split("/")[-1].upper() for rw in (w.get("referenced_works") or []) if str(rw).split("/")[-1].upper().startswith("W")]
            seed_work_ids = [(wid, lbl, refs or refs_by_wid.get(wid, [])) for (wid, lbl, refs) in seed_work_ids]

    by_key: dict[str, dict] = {}
    citations_raw = 0
    references_raw = 0

    def add_record(rec: dict, relation: str, seed_label: str):
        w_short = str(rec.get("openalex_id") or "").split("/")[-1].upper()
        if w_short in seen_work_ids:
            return
        doi_norm = mod.norm_doi(rec.get("doi"))
        k = f"doi:{doi_norm}" if doi_norm else f"oa:{w_short or rec.get('title','')}"
        if k in by_key:
            existing = by_key[k]
            sids = existing.setdefault("citation_seed_ids", [])
            if seed_label not in sids:
                sids.append(seed_label)
            return
        rec = dict(rec)
        rec["source"] = "openalex"
        rec["provider"] = "OpenAlex-citation-expand"
        rec["citation_relation"] = relation
        rec["citation_seed_id"] = seed_label
        rec["citation_seed_ids"] = [seed_label]
        by_key[k] = rec

    for w_id, seed_label, seed_refs in seed_work_ids[:6]:
        # 1. Forward citations (papers citing this seed)
        p_fwd = {"filter": f"cites:{w_id}", "per-page": "25", "sort": "cited_by_count:desc"}
        if oa_key:
            p_fwd["api_key"] = oa_key
        fwd_res, err = mod.fetch_json(
            f"https://api.openalex.org/works?{urlencode(p_fwd)}",
            attempts=2,
            timeout=25,
            provider="openalex",
            executed_query=f"cites:{w_id}",
            has_key=bool(oa_key),
            extra_secrets=[oa_key] if oa_key else None,
            call_log=provider_calls,
            page_info={"direction": "forward", "seed": w_id, "per_page": 25},
        )
        if err:
            failures.append(f"forward({w_id}): {err}")
        elif fwd_res is not None:
            items = fwd_res.get("results") or []
            citations_raw += len(items)
            if provider_calls:
                provider_calls[-1]["returned_count"] = len(items)
                if not items:
                    provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
            for w in items:
                add_record(mod.normalize_openalex(w), "cites_seed", seed_label)

        # 2. Backward references (via referenced_works batch lookup, or cited_by fallback)
        if seed_refs:
            batch_refs = [r for r in seed_refs if r not in seen_work_ids][:25]
            if batch_refs:
                p_bwd = {"filter": f"openalex:{'|'.join(batch_refs)}", "per-page": str(len(batch_refs))}
                if oa_key:
                    p_bwd["api_key"] = oa_key
                bwd_res, err2 = mod.fetch_json(
                    f"https://api.openalex.org/works?{urlencode(p_bwd)}",
                    attempts=2,
                    timeout=25,
                    provider="openalex",
                    executed_query=f"referenced_works_of:{w_id}",
                    has_key=bool(oa_key),
                    extra_secrets=[oa_key] if oa_key else None,
                    call_log=provider_calls,
                    page_info={"direction": "backward_refs", "seed": w_id, "requested": len(batch_refs)},
                )
                if err2:
                    failures.append(f"backward_refs({w_id}): {err2}")
                elif bwd_res is not None:
                    items2 = bwd_res.get("results") or []
                    references_raw += len(items2)
                    if provider_calls:
                        provider_calls[-1]["returned_count"] = len(items2)
                        if not items2:
                            provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
                    for w in items2:
                        add_record(mod.normalize_openalex(w), "referenced_by_seed", seed_label)
        else:
            p_bwd = {"filter": f"cited_by:{w_id}", "per-page": "20", "sort": "cited_by_count:desc"}
            if oa_key:
                p_bwd["api_key"] = oa_key
            bwd_res, err2 = mod.fetch_json(
                f"https://api.openalex.org/works?{urlencode(p_bwd)}",
                attempts=2,
                timeout=25,
                provider="openalex",
                executed_query=f"cited_by:{w_id}",
                has_key=bool(oa_key),
                extra_secrets=[oa_key] if oa_key else None,
                call_log=provider_calls,
                page_info={"direction": "backward_cited_by", "seed": w_id, "per_page": 20},
            )
            if err2:
                failures.append(f"backward_cited_by({w_id}): {err2}")
            elif bwd_res is not None:
                items2 = bwd_res.get("results") or []
                references_raw += len(items2)
                if provider_calls:
                    provider_calls[-1]["returned_count"] = len(items2)
                    if not items2:
                        provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
                for w in items2:
                    add_record(mod.normalize_openalex(w), "referenced_by_seed", seed_label)

    all_candidates = list(by_key.values())
    citation_unique = len(all_candidates)
    wl_kept = []
    wl_pending = []
    wl_excluded = []
    for r in all_candidates:
        wl_info = wl.check(r.get("venue_issns"), r.get("venue"))
        r["whitelist_status"] = wl_info.get("status")
        r["whitelist_tier"] = wl_info.get("tier_summary")
        r["whitelist_score"] = wl_info.get("priority_score", 0)
        if wl_info.get("status") == "WHITELIST":
            wl_kept.append(r)
        elif wl_info.get("status") == "PENDING_VERIFY":
            wl_pending.append(r)
        else:
            wl_excluded.append(r)

    kept_pool = wl_kept + wl_pending if (wl.loaded and (wl_kept or wl_pending)) else all_candidates
    final_records = kept_pool[:max_results]
    deferred_by_budget = [
        {**r, "status_tag": "deferred_by_budget", "deferred_reason": "budget_max_results"}
        for r in kept_pool[max_results:]
    ]
    whitelist_excluded_records = [
        {
            "doi": r.get("doi"),
            "openalex_id": r.get("openalex_id"),
            "title": r.get("title"),
            "venue": r.get("venue"),
            "whitelist_status": r.get("whitelist_status"),
            "citation_relation": r.get("citation_relation"),
            "citation_seed_id": r.get("citation_seed_id"),
            "status_tag": "whitelist_excluded",
            "deferred_reason": "whitelist_excluded",
        }
        for r in (wl_excluded if (wl.loaded and (wl_kept or wl_pending)) else [])
    ]

    agg_status, error_details = rr.aggregate_provider_status(provider_calls, len(final_records))
    if seed_count > 0 and len(seed_work_ids) == 0 and agg_status not in rr.ALL_FAILURE_STATUSES:
        agg_status = rr.STATUS_SUCCESS_EMPTY if not failures else rr.STATUS_NETWORK_ERROR

    executor_completed = agg_status not in rr.ALL_FAILURE_STATUSES
    provider_status = {
        "openalex": agg_status,
        "calls_total": len(provider_calls),
        "calls_failed": sum(1 for c in provider_calls if c.get("status") in rr.ALL_FAILURE_STATUSES),
    }

    out = {
        "skill": "citation-expansion",
        "provider": "openalex",
        "status": agg_status,
        "executor_completed": executor_completed,
        "seed_count": seed_count,
        "valid_seed_count": len(seed_work_ids),
        "references_raw": references_raw,
        "citations_raw": citations_raw,
        "citation_unique": citation_unique,
        "whitelist_kept_count": len(wl_kept),
        "whitelist_pending_count": len(wl_pending),
        "whitelist_excluded_count": len(whitelist_excluded_records),
        "truncated_by_max_results_count": len(deferred_by_budget),
        "whitelist_filtered_count": len(final_records),
        "record_count": len(final_records),
        "records": final_records,
        "deferred_by_budget": deferred_by_budget,
        "whitelist_excluded_records": whitelist_excluded_records,
        "provider_status": provider_status,
        "provider_calls": provider_calls,
        "failures": failures,
        "error_details": error_details or failures,
        "run_at": datetime.now(timezone.utc).isoformat(),
    }
    if not executor_completed:
        out["error"] = "; ".join(error_details or failures) or "citation expansion failed"
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
