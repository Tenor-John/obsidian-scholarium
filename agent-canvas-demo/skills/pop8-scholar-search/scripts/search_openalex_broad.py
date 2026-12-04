#!/usr/bin/env python3
"""Broad multi-source recall + PubMed/Scopus + OpenAlex 2-hop citation snowballing + strict whitelist & topical entity ranking."""
from __future__ import annotations
import json, os, re, sys, time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, build_opener, ProxyHandler
from urllib.error import HTTPError, URLError

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

# Import shared helpers from nature-academic-search
_PRECISE_SCRIPT = Path(__file__).resolve().parents[2] / "nature-academic-search" / "scripts" / "search_openalex.py"
import importlib.util
_spec = importlib.util.spec_from_file_location("search_openalex_precise", _PRECISE_SCRIPT)
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)

resolve_secret = _mod.resolve_secret
load_query = _mod.load_query
norm_doi = _mod.norm_doi
norm_issn = _mod.norm_issn
WhitelistChecker = _mod.WhitelistChecker
sanitize_for_openalex = _mod.sanitize_for_openalex
term_bag_for_openalex = _mod.term_bag_for_openalex
fetch_json = _mod.fetch_json
normalize_openalex = _mod.normalize_openalex
backfill_by_doi = _mod.backfill_by_doi
extract_entity_groups = _mod.extract_entity_groups
compute_topical_score = _mod.compute_topical_score
merge_and_dedupe = _mod.merge_and_dedupe
rr = _mod.rr


def search_pubmed_inline(query: str, api_key: str, retmax: int = 35, call_log: list[dict] | None = None) -> list[dict]:
    q_clean = re.sub(r"[*?]", "", query).strip()
    if not q_clean:
        return []
    eutils = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
    params = {"db": "pubmed", "term": q_clean, "retmode": "json", "retmax": str(retmax), "sort": "relevance"}
    if api_key:
        params["api_key"] = api_key
    payload, err = fetch_json(f"{eutils}/esearch.fcgi?{urlencode(params)}", attempts=2, timeout=20, provider="pubmed", executed_query=q_clean, has_key=bool(api_key), extra_secrets=[api_key] if api_key else None, call_log=call_log, page_info={"retmax": retmax})
    if err and api_key and "invalid" in err.lower():
        params.pop("api_key", None)
        payload, err = fetch_json(f"{eutils}/esearch.fcgi?{urlencode(params)}", attempts=2, timeout=20, provider="pubmed", executed_query=q_clean, has_key=False, call_log=call_log, page_info={"retmax": retmax})
    if err or not payload:
        return []
    pmids = (payload.get("esearchresult") or {}).get("idlist") or []
    if call_log:
        call_log[-1]["returned_count"] = len(pmids)
        call_log[-1]["total_reported"] = (payload.get("esearchresult") or {}).get("count")
        if not pmids:
            call_log[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
    if not pmids:
        return []
    sum_params = {"db": "pubmed", "id": ",".join(pmids), "retmode": "json"}
    if api_key and "api_key" in params:
        sum_params["api_key"] = api_key
    sum_payload, sum_err = fetch_json(f"{eutils}/esummary.fcgi?{urlencode(sum_params)}", attempts=2, timeout=20, provider="pubmed", executed_query=f"esummary:{len(pmids)}_pmids", has_key=bool(api_key and "api_key" in params), extra_secrets=[api_key] if api_key else None, call_log=call_log)
    if sum_err or not sum_payload:
        return []
    result = sum_payload.get("result") or {}
    out = []
    for pmid in pmids:
        s = result.get(pmid)
        if not isinstance(s, dict):
            continue
        doi = ""
        for aid in (s.get("articleids") or []):
            if aid.get("idtype") == "doi":
                doi = norm_doi(aid.get("value"))
                break
        issns = []
        for k in ("issn", "essn"):
            ni = norm_issn(s.get(k))
            if ni and ni not in issns:
                issns.append(ni)
        m_yr = re.search(r"\d{4}", str(s.get("pubdate") or ""))
        year = int(m_yr.group(0)) if m_yr else None
        out.append({
            "provider": "PubMed",
            "source": "pubmed",
            "openalex_id": "",
            "pmid": pmid,
            "doi": f"https://doi.org/{doi}" if doi else "",
            "title": s.get("title"),
            "year": year,
            "venue": s.get("fulljournalname") or s.get("source"),
            "venue_issn_l": issns[0] if issns else None,
            "venue_issns": issns,
            "cited_by_count": 0,
            "is_oa": False,
            "oa_status": None,
            "pdf_url": None,
            "landing_page_url": (f"https://doi.org/{doi}" if doi else f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/"),
            "abstract": None,
            "evidence_status": "metadata_only",
        })
    return out


def snowball_openalex_citations(seeds: list[dict], api_key: str, max_per_direction: int = 25) -> list[dict]:
    oa_ids = []
    ref_ids = []
    for s in seeds[:6]:
        oid = str(s.get("openalex_id") or "").replace("https://openalex.org/", "").strip()
        if re.match(r"^W\d+$", oid):
            oa_ids.append(oid)
    if not oa_ids:
        return []
    out: list[dict] = []
    # 1. Forward citations (papers citing the top seeds)
    pdict = {"filter": f"cites:{'|'.join(oa_ids[:6])}", "per-page": str(max_per_direction), "sort": "cited_by_count:desc"}
    if api_key:
        pdict["api_key"] = api_key
    payload, err = fetch_json(f"https://api.openalex.org/works?{urlencode(pdict)}", attempts=2, timeout=20)
    if not err and payload:
        for w in (payload.get("results") or []):
            rec = normalize_openalex(w)
            rec["provider"] = "OpenAlex-Snowball-Forward"
            rec["citation_relation"] = "citing_seed"
            out.append(rec)
    # 2. Backward references from top 3 seeds
    seed_filter = "openalex:" + "|".join(oa_ids[:3])
    sdict = {"filter": seed_filter, "select": "id,referenced_works", "per-page": "3"}
    if api_key:
        sdict["api_key"] = api_key
    spayload, serr = fetch_json(f"https://api.openalex.org/works?{urlencode(sdict)}", attempts=2, timeout=20)
    if not serr and spayload:
        for w in (spayload.get("results") or []):
            for rw in (w.get("referenced_works") or [])[:12]:
                rid = str(rw).replace("https://openalex.org/", "").strip()
                if re.match(r"^W\d+$", rid) and rid not in ref_ids:
                    ref_ids.append(rid)
    if ref_ids:
        rdict = {"filter": f"openalex:{'|'.join(ref_ids[:25])}", "per-page": str(min(25, len(ref_ids)))}
        if api_key:
            rdict["api_key"] = api_key
        rpayload, rerr = fetch_json(f"https://api.openalex.org/works?{urlencode(rdict)}", attempts=2, timeout=20)
        if not rerr and rpayload:
            for w in (rpayload.get("results") or []):
                rec = normalize_openalex(w)
                rec["provider"] = "OpenAlex-Snowball-Backward"
                rec["citation_relation"] = "referenced_by_seed"
                out.append(rec)
    return out


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    query = load_query(sys.argv)
    if not query.strip():
        print(json.dumps({"error": "query required"}, ensure_ascii=False))
        return 2
    query = query.strip()
    oa_key = resolve_secret(root, "openalex-api-key.txt", ["OPENALEX_API_KEY"])
    pm_key = resolve_secret(root, "pubmed-api-key.txt", ["NCBI_API_KEY", "PUBMED_API_KEY"])
    wl = WhitelistChecker(root)
    groups = extract_entity_groups(query)

    sanitized = sanitize_for_openalex(query)
    raw_records: list[dict] = []
    provider_calls: list[dict] = []

    # 1. Broad OpenAlex query (relevance + citation sort)
    for sort_mode in ("cited_by_count:desc", "publication_date:desc"):
        pdict = {"search": sanitized, "per-page": "50", "sort": sort_mode}
        if oa_key:
            pdict["api_key"] = oa_key
        payload, err = fetch_json(f"https://api.openalex.org/works?{urlencode(pdict)}", attempts=2, timeout=25, provider="openalex", executed_query=sanitized, has_key=bool(oa_key), extra_secrets=[oa_key] if oa_key else None, call_log=provider_calls, page_info={"per_page": 50, "sort": sort_mode})
        if not err and payload:
            items = payload.get("results") or []
            if provider_calls:
                provider_calls[-1]["returned_count"] = len(items)
                provider_calls[-1]["total_reported"] = (payload.get("meta") or {}).get("count")
                if not items:
                    provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
            for w in items:
                rec = normalize_openalex(w)
                rec["provider"] = "OpenAlex-broad"
                raw_records.append(rec)

    # 2. Pairwise entity sub-queries when query has >=3 entity groups (captures papers missing one optional block)
    if len(groups) >= 2:
        core_terms = [f'("{g[0]}")' if " " in g[0] else g[0] for g in groups[:3] if g]
        sub_q = " AND ".join(core_terms)
        if sub_q and sub_q.lower() != sanitized.lower():
            pdict = {"search": sub_q, "per-page": "50", "sort": "relevance_score:desc"}
            if oa_key:
                pdict["api_key"] = oa_key
            payload, err = fetch_json(f"https://api.openalex.org/works?{urlencode(pdict)}", attempts=2, timeout=25, provider="openalex", executed_query=sub_q, has_key=bool(oa_key), extra_secrets=[oa_key] if oa_key else None, call_log=provider_calls, page_info={"per_page": 50, "sort": "relevance_score:desc"})
            if not err and payload:
                items = payload.get("results") or []
                if provider_calls:
                    provider_calls[-1]["returned_count"] = len(items)
                    if not items:
                        provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
                for w in items:
                    rec = normalize_openalex(w)
                    rec["provider"] = "OpenAlex-core-entities"
                    raw_records.append(rec)

    # 3. PubMed search
    raw_records.extend(search_pubmed_inline(query, pm_key, retmax=35, call_log=provider_calls))

    # Pre-score & pick top on-topic seeds for citation snowballing
    prelim = merge_and_dedupe(raw_records)
    for r in prelim:
        mg, ts = compute_topical_score(r, groups)
        r["topical_matched_groups"] = mg
        r["topical_score"] = ts
    prelim.sort(key=lambda x: (x.get("topical_matched_groups", 0), x.get("topical_score", 0), x.get("cited_by_count") or 0), reverse=True)
    top_seeds = [r for r in prelim if r.get("topical_score", 0) >= 60 and r.get("openalex_id")][:6]
    if top_seeds:
        raw_records.extend(snowball_openalex_citations(top_seeds, oa_key, max_per_direction=25))

    deduped = merge_and_dedupe(raw_records)
    enriched_count = backfill_by_doi(deduped, oa_key, wl)

    whitelist_kept: list[dict] = []
    pending_verify: list[dict] = []
    excluded_non_wl: list[dict] = []

    for r in deduped:
        wl_info = wl.check(r.get("venue_issns"), r.get("venue"))
        mg, ts = compute_topical_score(r, groups)
        r["whitelist_status"] = wl_info.get("status")
        r["whitelist_tier"] = wl_info.get("tier_summary")
        r["whitelist_score"] = wl_info.get("priority_score", 0)
        r["whitelist_matched_by"] = wl_info.get("matched_by", "")
        r["topical_matched_groups"] = mg
        r["topical_total_groups"] = len(groups)
        r["topical_score"] = ts
        if wl_info.get("canonical_issn") and wl_info["canonical_issn"] not in (r.get("venue_issns") or []):
            r.setdefault("venue_issns", []).insert(0, wl_info["canonical_issn"])
            r["venue_issn_l"] = wl_info["canonical_issn"]
        if wl_info.get("status") == "WHITELIST":
            whitelist_kept.append(r)
        elif wl_info.get("status") == "PENDING_VERIFY":
            pending_verify.append(r)
        else:
            excluded_non_wl.append(r)

    sort_key = lambda item: (
        item.get("topical_matched_groups", 0),
        item.get("topical_score", 0),
        item.get("whitelist_score", 0),
        item.get("cited_by_count") or 0,
    )
    whitelist_kept.sort(key=sort_key, reverse=True)
    pending_verify.sort(key=sort_key, reverse=True)

    final_records = whitelist_kept if (wl.loaded and whitelist_kept) else (whitelist_kept + pending_verify if wl.loaded else deduped)
    agg_status, error_details = rr.aggregate_provider_status(provider_calls, len(final_records))
    unfinished_sources = list(dict.fromkeys(c.get("database") for c in provider_calls if c.get("status") in rr.ALL_FAILURE_STATUSES))

    out_manifest = {
        "provider": "OpenAlex-broad+PubMed+CitationSnowball",
        "skill": "pop8-scholar-search",
        "status": agg_status,
        "executor_completed": agg_status not in rr.ALL_FAILURE_STATUSES,
        "query": query,
        "query_sent_to_openalex": sanitized,
        "api_key_used": bool(oa_key),
        "run_at": datetime.now(timezone.utc).isoformat(),
        "result_count_reported": len(final_records) if agg_status not in rr.ALL_FAILURE_STATUSES else None,
        "record_count": len(final_records),
        "provider_calls": provider_calls,
        "unfinished_sources": unfinished_sources,
        "error_details": error_details,
        "whitelist_summary": {
            "loaded": wl.loaded,
            "whitelist_kept": len(whitelist_kept),
            "pending_verify_held": len(pending_verify),
            "excluded_non_whitelist": len(excluded_non_wl),
            "doi_backfilled": enriched_count,
            "snowball_seeds": len(top_seeds),
        },
        "records": final_records,
        "limitations": ["broad metadata + citation snowball search", "strict whitelist enforced"],
    }
    if agg_status in rr.ALL_FAILURE_STATUSES:
        out_manifest["error"] = "; ".join(error_details) or "Broad multi-source search failed"
    print(json.dumps(out_manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
