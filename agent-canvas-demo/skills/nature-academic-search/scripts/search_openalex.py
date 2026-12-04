#!/usr/bin/env python3
"""Multi-source precision retrieval + DOI backfill + strict 3-bucket journal whitelist + topical entity-first ranking."""
from __future__ import annotations
import json, os, re, sys, time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode, quote
from urllib.request import Request, urlopen, build_opener, ProxyHandler
from urllib.error import HTTPError, URLError

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

_SHARED_DIR = Path(__file__).resolve().parents[2] / "_shared"
if str(_SHARED_DIR) not in sys.path:
    sys.path.insert(0, str(_SHARED_DIR))
import retrieval_reliability as rr


def resolve_secret(root: Path, filename: str, env_vars: list[str] | None = None) -> str:
    for ev in (env_vars or []):
        val = os.environ.get(ev, "").strip()
        if val:
            return val
    for base in [Path(root), *Path(root).parents][:6]:
        candidate = base / "Scholarium" / "secrets" / filename
        if candidate.exists():
            try:
                return candidate.read_text(encoding="utf-8").strip().lstrip("\ufeff")
            except Exception:
                return ""
    return ""


def load_query(argv: list[str]) -> str:
    raw = (argv[2] if len(argv) > 2 else "").strip()
    return rr.safe_load_input_text(raw)


def norm_doi(value: str | None) -> str:
    if not value:
        return ""
    s = str(value).strip()
    s = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", s, flags=re.I)
    s = re.sub(r"^doi:\s*", "", s, flags=re.I)
    return s.strip().lower()


def norm_issn(value: str | None) -> str:
    if not value:
        return ""
    raw = re.sub(r"[^0-9Xx]", "", str(value)).upper()
    if len(raw) == 8:
        return f"{raw[:4]}-{raw[4:]}"
    return ""


def norm_jname(name: str | None) -> str:
    if not name:
        return ""
    s = str(name).upper().strip()
    s = s.replace("&", " AND ").replace("—", "-").replace("–", "-")
    s = re.sub(r"[^A-Z0-9\u4e00-\u9fff\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def resolve_whitelist_dir(root: Path) -> Path | None:
    candidates = []
    env_dir = os.environ.get("SCHOLARIUM_JOURNAL_WHITELIST_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir))
    for base in [Path(root), *Path(root).parents][:8]:
        candidates.append(base / "Scholarium" / "journal-whitelist")
    candidates.append(Path(r"T:\Presentation_Meeting\Dual-Excitation Kinetic Coupling Theory\期刊分区白名单"))
    for c in candidates:
        try:
            if (c / "whitelist_journals.json").exists():
                return c
        except Exception:
            pass
    return None


class WhitelistChecker:
    """Strict 3-bucket journal whitelist verifier (WHITELIST / PENDING_VERIFY / BLACKLIST / NOT_INCLUDED)."""
    def __init__(self, root: Path):
        self.wl_dir = resolve_whitelist_dir(root)
        self.by_issn: dict[str, dict] = {}
        self.by_name: dict[str, str] = {}
        self.blacklist: dict[str, dict] = {}
        self.loaded = False
        if self.wl_dir:
            try:
                wl_file = self.wl_dir / "whitelist_journals.json"
                raw_wl = json.loads(wl_file.read_text(encoding="utf-8").lstrip("\ufeff"))
                self.by_issn = dict(raw_wl)
                for primary_issn, j in list(raw_wl.items()):
                    for issn in j.get("all_issns", []):
                        ni = norm_issn(issn)
                        if ni and ni not in self.by_issn:
                            self.by_issn[ni] = j
                    for nm in j.get("names", []):
                        key = norm_jname(nm)
                        if key:
                            self.by_name[key] = primary_issn
                bl_file = self.wl_dir / "blacklist.json"
                if bl_file.exists():
                    self.blacklist = json.loads(bl_file.read_text(encoding="utf-8").lstrip("\ufeff"))
                self.loaded = True
            except Exception:
                self.loaded = False

    def check(self, issns: list[str] | None = None, journal_name: str | None = None) -> dict:
        if not self.loaded:
            return {"status": "WHITELIST_UNAVAILABLE", "reason": "未加载到期刊分区白名单", "priority_score": 0, "tier_summary": "未核验"}
        clean_issns = [norm_issn(x) for x in (issns or []) if norm_issn(x)]
        jname_norm = norm_jname(journal_name)
        for issn in clean_issns:
            if issn in self.blacklist:
                bl = self.blacklist[issn]
                return {"status": "BLACKLIST", "matched_by": f"ISSN:{issn}", "reason": bl.get("reasons", ["黑名单/预警/会议"]), "priority_score": -100, "tier_summary": "黑名单/排除"}
        if jname_norm:
            for _, bl in self.blacklist.items():
                if norm_jname(bl.get("name", "")) == jname_norm:
                    return {"status": "BLACKLIST", "matched_by": f"NAME:{journal_name}", "reason": bl.get("reasons", ["黑名单/预警/会议"]), "priority_score": -100, "tier_summary": "黑名单/排除"}
        for issn in clean_issns:
            if issn in self.by_issn:
                return self._format_wl(self.by_issn[issn], f"ISSN精确匹配:{issn}", "WHITELIST")
        if jname_norm and jname_norm in self.by_name:
            primary_issn = self.by_name[jname_norm]
            return self._format_wl(self.by_issn[primary_issn], f"期刊名精确匹配:{journal_name}", "WHITELIST")
        if jname_norm and len(jname_norm) >= 6:
            candidates = []
            for key, primary_issn in self.by_name.items():
                if len(key) >= 6 and (jname_norm in key or key in jname_norm):
                    j = self.by_issn[primary_issn]
                    candidates.append((j.get("priority_score", 0), primary_issn, j))
            if candidates:
                candidates.sort(key=lambda x: -x[0])
                best_j = candidates[0][2]
                return self._format_wl(best_j, f"期刊名模糊匹配(待核验):{journal_name} -> {(best_j.get('names') or [''])[0]}", "PENDING_VERIFY")
        return {"status": "NOT_INCLUDED", "matched_by": "NONE", "reason": "不在白名单中", "priority_score": 0, "tier_summary": "未收录"}

    def _format_wl(self, j: dict, matched_by: str, status: str) -> dict:
        parts = []
        if j.get("fqb_tier"):
            top = " (Top)" if j.get("fqb_top") else ""
            parts.append(f"中科院{j['fqb_tier']}区{top}")
        if j.get("xr_tier"):
            parts.append(f"新锐{j['xr_tier']}区")
        if j.get("jcr_best_quartile"):
            parts.append(f"JCR {j['jcr_best_quartile']}")
        if j.get("if_2025"):
            parts.append(f"IF={j['if_2025']}")
        return {
            "status": status,
            "matched_by": matched_by,
            "canonical_issn": j.get("issn", ""),
            "all_issns": j.get("all_issns", []),
            "canonical_name": (j.get("names") or [""])[0],
            "fqb_tier": j.get("fqb_tier"),
            "fqb_top": j.get("fqb_top"),
            "xr_tier": j.get("xr_tier"),
            "jcr_quartile": j.get("jcr_best_quartile"),
            "if_2025": j.get("if_2025"),
            "priority_score": j.get("priority_score", 0),
            "tier_summary": " / ".join(parts) if parts else "白名单收录",
        }


def sanitize_for_openalex(query: str) -> str:
    return re.sub(r"\s{2,}", " ", re.sub(r"[*?]", "", query)).strip()


def term_bag_for_openalex(query: str) -> str:
    phrases = re.findall(r'"([^"]+)"', query)
    without_phrases = re.sub(r'"[^"]+"', " ", query)
    without_boolean = re.sub(r"\b(?:AND|OR|NOT)\b", " ", without_phrases, flags=re.I)
    without_boolean = re.sub(r"[*?()]", " ", without_boolean)
    raw_terms = phrases + re.split(r"[\s,;]+", without_boolean)
    seen, terms = set(), []
    for term in raw_terms:
        cleaned = re.sub(r"\s+", " ", re.sub(r"[*?]", " ", term).strip(" '\"\t\r\n")).strip()
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            terms.append(cleaned)
    return " ".join(terms)


def fetch_json(url: str, headers: dict | None = None, attempts: int = 3, timeout: int = 25, delay: float = 1.5, *, provider: str = "openalex", executed_query: str = "", has_key: bool = False, extra_secrets: list[str] | None = None, call_log: list[dict] | None = None, page_info: dict | None = None) -> tuple[dict | None, str | None]:
    payload, tel = rr.reliable_request(
        provider,
        url,
        headers=headers,
        executed_query=executed_query,
        has_key=has_key,
        expect_format="json",
        max_attempts=attempts,
        timeout=float(timeout),
        base_delay=delay,
        extra_secrets=extra_secrets,
        page_info=page_info,
    )
    if call_log is not None:
        call_log.append(tel)
    if tel.get("status") in rr.ALL_FAILURE_STATUSES:
        return None, f"[{tel.get('status')}] {tel.get('error_message')}"
    return (payload if isinstance(payload, dict) else None), None


def abstract_from_index(inv: dict | None) -> str | None:
    if not isinstance(inv, dict):
        return None
    parts = []
    for word, indexes in inv.items():
        for idx in indexes or []:
            parts.append((idx, word))
    return " ".join(word for _, word in sorted(parts)) if parts else None


def normalize_openalex(work: dict) -> dict:
    loc = work.get("best_oa_location") or {}
    primary = work.get("primary_location") or {}
    source = (primary.get("source") or loc.get("source") or {})
    issns = []
    if source.get("issn_l"):
        issns.append(source.get("issn_l"))
    for x in (source.get("issn") or []):
        if x not in issns:
            issns.append(x)
    doi = norm_doi(work.get("doi"))
    return {
        "provider": "OpenAlex",
        "source": "openalex",
        "openalex_id": work.get("id"),
        "doi": f"https://doi.org/{doi}" if doi else work.get("doi"),
        "title": work.get("display_name"),
        "year": work.get("publication_year"),
        "venue": source.get("display_name"),
        "venue_issn_l": source.get("issn_l"),
        "venue_issns": issns,
        "cited_by_count": work.get("cited_by_count") or 0,
        "is_oa": bool((work.get("open_access") or {}).get("is_oa")),
        "oa_status": (work.get("open_access") or {}).get("oa_status"),
        "pdf_url": loc.get("pdf_url") or primary.get("pdf_url"),
        "landing_page_url": loc.get("landing_page_url") or primary.get("landing_page_url") or (f"https://doi.org/{doi}" if doi else None),
        "abstract": abstract_from_index(work.get("abstract_inverted_index")),
        "evidence_status": "metadata_only",
    }


def search_crossref(query: str, max_results: int = 40, call_log: list[dict] | None = None) -> list[dict]:
    q_clean = term_bag_for_openalex(query)[:300]
    if not q_clean:
        return []
    params = urlencode({"query.bibliographic": q_clean, "rows": str(min(max_results, 50)), "filter": "type:journal-article"})
    payload, err = fetch_json(f"https://api.crossref.org/works?{params}", attempts=2, timeout=20, provider="crossref", executed_query=q_clean, call_log=call_log, page_info={"rows": min(max_results, 50)})
    if err or not payload:
        return []
    items = (payload.get("message") or {}).get("items") or []
    if call_log:
        call_log[-1]["returned_count"] = len(items)
        call_log[-1]["total_reported"] = (payload.get("message") or {}).get("total-results")
        if len(items) == 0:
            call_log[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
    out = []
    for it in items:
        titles = it.get("title") or []
        title = titles[0] if titles else ""
        if not title:
            continue
        doi = norm_doi(it.get("DOI"))
        containers = it.get("container-title") or []
        venue = containers[0] if containers else ""
        issns = [norm_issn(x) for x in (it.get("ISSN") or []) if norm_issn(x)]
        year = None
        for df in ("published-print", "published-online", "issued", "created"):
            parts = ((it.get(df) or {}).get("date-parts") or [[]])[0]
            if parts and isinstance(parts[0], int):
                year = parts[0]
                break
        abstract = re.sub(r"<[^>]+>", " ", str(it.get("abstract") or "")).strip() or None
        pdf_url = None
        for lk in (it.get("link") or []):
            if "pdf" in str(lk.get("content-type", "")).lower():
                pdf_url = lk.get("URL")
                break
        out.append({
            "provider": "Crossref",
            "source": "crossref",
            "openalex_id": "",
            "doi": f"https://doi.org/{doi}" if doi else "",
            "title": title,
            "year": year,
            "venue": venue,
            "venue_issn_l": issns[0] if issns else None,
            "venue_issns": issns,
            "cited_by_count": it.get("is-referenced-by-count") or 0,
            "is_oa": bool(pdf_url),
            "oa_status": None,
            "pdf_url": pdf_url,
            "landing_page_url": it.get("URL") or (f"https://doi.org/{doi}" if doi else None),
            "abstract": abstract,
            "evidence_status": "metadata_only",
        })
    return out


def search_semantic_scholar(query: str, api_key: str, max_results: int = 35, call_log: list[dict] | None = None) -> list[dict]:
    q_clean = term_bag_for_openalex(query)[:240]
    if not q_clean:
        return []
    params = urlencode({
        "query": q_clean,
        "limit": str(min(max_results, 50)),
        "fields": "title,year,venue,publicationVenue,externalIds,abstract,citationCount,isOpenAccess,openAccessPdf",
    })
    headers = {"x-api-key": api_key} if api_key else {}
    payload, err = fetch_json(f"https://api.semanticscholar.org/graph/v1/paper/search?{params}", headers=headers, attempts=2, timeout=20, provider="semantic-scholar", executed_query=q_clean, has_key=bool(api_key), extra_secrets=[api_key] if api_key else None, call_log=call_log, page_info={"limit": min(max_results, 50)})
    if err or not payload:
        return []
    data_items = payload.get("data") or []
    if call_log:
        call_log[-1]["returned_count"] = len(data_items)
        call_log[-1]["total_reported"] = payload.get("total")
        if len(data_items) == 0:
            call_log[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
    out = []
    for it in data_items:
        title = it.get("title") or ""
        if not title:
            continue
        ext = it.get("externalIds") or {}
        doi = norm_doi(ext.get("DOI"))
        pvenue = it.get("publicationVenue") or {}
        venue = pvenue.get("name") or it.get("venue") or ""
        issns = []
        if pvenue.get("issn"):
            ni = norm_issn(pvenue["issn"])
            if ni:
                issns.append(ni)
        oa_pdf = (it.get("openAccessPdf") or {}).get("url")
        pid = it.get("paperId") or ""
        out.append({
            "provider": "Semantic Scholar",
            "source": "semantic-scholar",
            "openalex_id": "",
            "doi": f"https://doi.org/{doi}" if doi else "",
            "title": title,
            "year": it.get("year"),
            "venue": venue,
            "venue_issn_l": issns[0] if issns else None,
            "venue_issns": issns,
            "cited_by_count": it.get("citationCount") or 0,
            "is_oa": bool(it.get("isOpenAccess") or oa_pdf),
            "oa_status": "oa" if it.get("isOpenAccess") else None,
            "pdf_url": oa_pdf,
            "landing_page_url": (f"https://doi.org/{doi}" if doi else f"https://www.semanticscholar.org/paper/{pid}"),
            "abstract": it.get("abstract"),
            "evidence_status": "metadata_only",
        })
    return out


def backfill_by_doi(records: list[dict], api_key: str, wl: WhitelistChecker) -> int:
    """Batch OpenAlex DOI lookup for records missing ISSN, failing whitelist by bogus ISSN, or missing abstract."""
    need_dois = []
    by_doi: dict[str, dict] = {}
    for r in records:
        doi = norm_doi(r.get("doi"))
        if not doi:
            continue
        issns = r.get("venue_issns") or []
        pre_wl = wl.check(issns, r.get("venue"))
        needs_issn = not issns or pre_wl.get("status") != "WHITELIST"
        needs_abs = not r.get("abstract") or len(str(r.get("abstract") or "")) < 60
        if needs_issn or needs_abs:
            if doi not in by_doi:
                by_doi[doi] = r
                need_dois.append(doi)
    if not need_dois:
        return 0
    enriched = 0
    for i in range(0, min(len(need_dois), 150), 40):
        batch = need_dois[i:i + 40]
        filter_str = "doi:" + "|".join(batch)
        pdict = {"filter": filter_str, "per-page": str(len(batch))}
        if api_key:
            pdict["api_key"] = api_key
        payload, err = fetch_json(f"https://api.openalex.org/works?{urlencode(pdict)}", attempts=2, timeout=20)
        if err or not payload:
            continue
        for w in (payload.get("results") or []):
            d = norm_doi(w.get("doi"))
            if not d or d not in by_doi:
                continue
            target = by_doi[d]
            oa_norm = normalize_openalex(w)
            for issn in (oa_norm.get("venue_issns") or []):
                if issn not in (target.get("venue_issns") or []):
                    target.setdefault("venue_issns", []).append(issn)
            if not target.get("venue_issn_l") and oa_norm.get("venue_issn_l"):
                target["venue_issn_l"] = oa_norm["venue_issn_l"]
            if not target.get("venue") and oa_norm.get("venue"):
                target["venue"] = oa_norm["venue"]
            if not target.get("openalex_id") and oa_norm.get("openalex_id"):
                target["openalex_id"] = oa_norm["openalex_id"]
            if (not target.get("abstract") or len(str(target.get("abstract") or "")) < 60) and oa_norm.get("abstract"):
                target["abstract"] = oa_norm["abstract"]
            if not target.get("pdf_url") and oa_norm.get("pdf_url"):
                target["pdf_url"] = oa_norm["pdf_url"]
                target["is_oa"] = True
            enriched += 1
    return enriched


def extract_entity_groups(query: str) -> list[list[str]]:
    """Extract conceptual AND blocks or key scientific entities from the Boolean query for topical ranking."""
    groups: list[list[str]] = []
    paren_blocks = re.findall(r"\(([^()]+)\)", query)
    for blk in paren_blocks:
        terms = []
        for phrase in re.findall(r'"([^"]+)"', blk):
            cleaned = re.sub(r"[*?]", "", phrase).strip().lower()
            if len(cleaned) >= 2:
                terms.append(cleaned)
        rem = re.sub(r'"[^"]+"', " ", blk)
        rem = re.sub(r"\b(?:AND|OR|NOT)\b", " ", rem, flags=re.I)
        for tok in re.split(r"[\s,;]+", rem):
            cleaned = re.sub(r"[*?()]", "", tok).strip().lower()
            if len(cleaned) >= 2:
                terms.append(cleaned)
        if terms:
            groups.append(list(dict.fromkeys(terms)))
    if not groups:
        bag = [t.lower() for t in term_bag_for_openalex(query).split() if len(t) >= 2]
        for t in bag[:8]:
            groups.append([t])
    return groups


def compute_topical_score(rec: dict, groups: list[list[str]]) -> tuple[int, int]:
    """Return (matched_group_count, topical_score) so multi-entity hits always outrank single-entity high-IF noise."""
    title = str(rec.get("title") or "").lower()
    abstract = str(rec.get("abstract") or "").lower()
    haystack = f"{title} {abstract}"
    if not groups:
        return 0, 50
    matched_groups = 0
    title_group_hits = 0
    for grp in groups:
        grp_hit = False
        grp_title_hit = False
        for term in grp:
            if len(term) <= 3:
                pat = rf"(?<![a-z0-9]){re.escape(term)}s?(?![a-z0-9])"
                if re.search(pat, haystack):
                    grp_hit = True
                if re.search(pat, title):
                    grp_title_hit = True
            else:
                if term in haystack:
                    grp_hit = True
                if term in title:
                    grp_title_hit = True
        if grp_hit:
            matched_groups += 1
        if grp_title_hit:
            title_group_hits += 1
    ratio = matched_groups / max(1, len(groups))
    title_ratio = title_group_hits / max(1, len(groups))
    score = int(round(ratio * 75 + title_ratio * 25))
    return matched_groups, score


def merge_and_dedupe(records: list[dict]) -> list[dict]:
    by_key: dict[str, dict] = {}
    for r in records:
        title = str(r.get("title") or "").strip()
        if not title:
            continue
        doi = norm_doi(r.get("doi"))
        tkey = re.sub(r"\W+", " ", title.lower()).strip()[:180]
        key = f"doi:{doi}" if doi else f"title:{tkey}"
        if key not in by_key:
            by_key[key] = dict(r)
            by_key[key]["sources_hit"] = [r.get("provider") or r.get("source") or "OpenAlex"]
        else:
            existing = by_key[key]
            src = r.get("provider") or r.get("source") or ""
            if src and src not in existing.get("sources_hit", []):
                existing.setdefault("sources_hit", []).append(src)
            if not existing.get("abstract") and r.get("abstract"):
                existing["abstract"] = r["abstract"]
            if not existing.get("pdf_url") and r.get("pdf_url"):
                existing["pdf_url"] = r["pdf_url"]
                existing["is_oa"] = True
            if not existing.get("openalex_id") and r.get("openalex_id"):
                existing["openalex_id"] = r["openalex_id"]
            for issn in (r.get("venue_issns") or []):
                if issn not in (existing.get("venue_issns") or []):
                    existing.setdefault("venue_issns", []).append(issn)
    return list(by_key.values())


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    query = load_query(sys.argv)
    if not query.strip():
        print(json.dumps({"error": "query required"}, ensure_ascii=False))
        return 2
    query = query.strip()
    oa_key = resolve_secret(root, "openalex-api-key.txt", ["OPENALEX_API_KEY"])
    s2_key = resolve_secret(root, "semantic-scholar-api-key.txt", ["SEMANTIC_SCHOLAR_API_KEY", "S2_API_KEY"])
    wl = WhitelistChecker(root)

    provider_calls: list[dict] = []

    def run_oa(search_string: str, per_page: int = 80):
        param_dict = {"search": search_string, "per-page": str(per_page), "sort": "relevance_score:desc"}
        if oa_key:
            param_dict["api_key"] = oa_key
        res, err = fetch_json(
            f"https://api.openalex.org/works?{urlencode(param_dict)}",
            attempts=3,
            timeout=30,
            provider="openalex",
            executed_query=search_string,
            has_key=bool(oa_key),
            extra_secrets=[oa_key] if oa_key else None,
            call_log=provider_calls,
            page_info={"per_page": per_page, "page": 1},
        )
        if not err and res is not None and provider_calls:
            items = res.get("results") or []
            provider_calls[-1]["returned_count"] = len(items)
            provider_calls[-1]["total_reported"] = (res.get("meta") or {}).get("count")
            if len(items) == 0:
                provider_calls[-1]["status"] = rr.STATUS_SUCCESS_EMPTY
        return res, err

    sanitized = sanitize_for_openalex(query)
    payload, error = run_oa(sanitized, per_page=80)
    if error and "HTTP 5" in error:
        fallback = term_bag_for_openalex(query)
        if fallback and fallback != sanitized:
            retry_payload, retry_error = run_oa(fallback, per_page=80)
            if not retry_error:
                payload, error, sanitized = retry_payload, None, fallback

    raw_records: list[dict] = []
    oa_total = None
    if payload:
        oa_total = (payload.get("meta") or {}).get("count")
        raw_records.extend(normalize_openalex(w) for w in (payload.get("results") or []))

    # Crossref + Semantic Scholar multi-source fusion (with full provider telemetry)
    cr_records = search_crossref(query, max_results=40, call_log=provider_calls)
    raw_records.extend(cr_records)
    s2_records = search_semantic_scholar(query, s2_key, max_results=35, call_log=provider_calls)
    raw_records.extend(s2_records)

    deduped = merge_and_dedupe(raw_records)
    enriched_count = backfill_by_doi(deduped, oa_key, wl)

    groups = extract_entity_groups(query)
    whitelist_kept: list[dict] = []
    pending_verify: list[dict] = []
    excluded_non_wl: list[dict] = []

    for r in deduped:
        wl_info = wl.check(r.get("venue_issns"), r.get("venue"))
        matched_groups, topical_score = compute_topical_score(r, groups)
        r["whitelist_status"] = wl_info.get("status")
        r["whitelist_tier"] = wl_info.get("tier_summary")
        r["whitelist_score"] = wl_info.get("priority_score", 0)
        r["whitelist_matched_by"] = wl_info.get("matched_by", "")
        r["topical_matched_groups"] = matched_groups
        r["topical_total_groups"] = len(groups)
        r["topical_score"] = topical_score
        if wl_info.get("canonical_issn") and wl_info["canonical_issn"] not in (r.get("venue_issns") or []):
            r.setdefault("venue_issns", []).insert(0, wl_info["canonical_issn"])
            r["venue_issn_l"] = wl_info["canonical_issn"]
        if wl_info.get("status") == "WHITELIST":
            whitelist_kept.append(r)
        elif wl_info.get("status") == "PENDING_VERIFY":
            pending_verify.append(r)
        else:
            excluded_non_wl.append(r)

    # Sort primarily by topical entity match count & score, then journal priority score, then citations
    sort_key = lambda item: (
        item.get("topical_matched_groups", 0),
        item.get("topical_score", 0),
        item.get("whitelist_score", 0),
        item.get("cited_by_count") or 0,
    )
    whitelist_kept.sort(key=sort_key, reverse=True)
    pending_verify.sort(key=sort_key, reverse=True)

    # Save audit ledger of whitelist & pending_verify & excluded records for Stage 1 traceability
    audit_dir = root / "literature" / "exports"
    try:
        audit_dir.mkdir(parents=True, exist_ok=True)
        (audit_dir / "stage1-search-precise-audit.json").write_text(json.dumps({
            "run_at": datetime.now(timezone.utc).isoformat(),
            "query": query,
            "query_sent_to_openalex": sanitized,
            "entity_groups": groups,
            "counts": {
                "raw_total": len(raw_records),
                "deduped_total": len(deduped),
                "doi_backfilled": enriched_count,
                "whitelist_kept": len(whitelist_kept),
                "pending_verify": len(pending_verify),
                "excluded_blacklist_or_not_included": len(excluded_non_wl),
            },
            "pending_verify_records": pending_verify[:50],
            "excluded_records_sample": [
                {"doi": x.get("doi"), "title": x.get("title"), "venue": x.get("venue"), "status": x.get("whitelist_status")}
                for x in excluded_non_wl[:80]
            ],
        }, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass

    # If whitelist is loaded and matched papers exist, strictly pass WHITELIST papers forward
    final_records = whitelist_kept if (wl.loaded and whitelist_kept) else (whitelist_kept + pending_verify if wl.loaded else deduped)

    agg_status, error_details = rr.aggregate_provider_status(provider_calls, len(final_records))
    unfinished_sources = [c.get("database") for c in provider_calls if c.get("status") in rr.ALL_FAILURE_STATUSES]

    if agg_status in rr.ALL_FAILURE_STATUSES:
        err_msg = "; ".join(error_details) or error or "All upstream academic databases failed"
        print(json.dumps({
            "provider": "OpenAlex+Crossref+S2",
            "skill": "nature-academic-search",
            "status": agg_status,
            "executor_completed": False,
            "query": query,
            "query_sent_to_openalex": sanitized,
            "api_key_used": bool(oa_key),
            "run_at": datetime.now(timezone.utc).isoformat(),
            "result_count_reported": None,
            "record_count": 0,
            "records": [],
            "provider_calls": provider_calls,
            "unfinished_sources": unfinished_sources,
            "error_details": error_details,
            "error": err_msg,
            "limitations": ["Multi-source search failed; see status, provider_calls, and error_details"],
        }, ensure_ascii=False, indent=2))
        return 0

    print(json.dumps({
        "provider": "OpenAlex+Crossref+S2",
        "skill": "nature-academic-search",
        "status": agg_status,
        "executor_completed": True,
        "query": query,
        "query_sent_to_openalex": sanitized,
        "api_key_used": bool(oa_key),
        "run_at": datetime.now(timezone.utc).isoformat(),
        "result_count_reported": oa_total if oa_total is not None else len(final_records),
        "record_count": len(final_records),
        "provider_calls": provider_calls,
        "unfinished_sources": unfinished_sources,
        "error_details": error_details,
        "whitelist_summary": {
            "loaded": wl.loaded,
            "whitelist_dir": str(wl.wl_dir) if wl.wl_dir else None,
            "whitelist_kept": len(whitelist_kept),
            "pending_verify_held": len(pending_verify),
            "excluded_non_whitelist": len(excluded_non_wl),
            "doi_backfilled": enriched_count,
        },
        "records": final_records,
        "limitations": [
            "strict journal whitelist enforced (fuzzy journal matches held in pending_verify)",
            "full-text reading required before evidence claims",
            *( [f"partial provider failures: {', '.join(unfinished_sources)}"] if unfinished_sources else [] ),
        ],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
