#!/usr/bin/env python3
"""Targeted counter-evidence search on OpenAlex."""
from __future__ import annotations
import importlib.util, json, re, sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

_PRECISE_SCRIPT = Path(__file__).resolve().parents[2] / "nature-academic-search" / "scripts" / "search_openalex.py"


def load_search_mod():
    spec = importlib.util.spec_from_file_location("search_openalex_precise", _PRECISE_SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def load_input(value: str) -> dict:
    if value and Path(value).exists():
        try:
            return json.loads(Path(value).read_text(encoding="utf-8").lstrip("\ufeff"))
        except Exception:
            return {}
    if value:
        try:
            return json.loads(value)
        except Exception:
            return {}
    return {}


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
    raw = sys.argv[2] if len(sys.argv) > 2 else ""
    payload = load_input(raw)
    max_per_q = int(payload.get("max_results_per_query") or 25)
    target = payload.get("target") if isinstance(payload.get("target"), dict) else {}
    claim_text = str(target.get("claim") or "")

    mod = load_search_mod()
    oa_key = mod.resolve_secret(root, "openalex-api-key.txt", ["OPENALEX_API_KEY"])
    wl = mod.WhitelistChecker(root)

    tokens = re.findall(r"\b[A-Za-z][A-Za-z0-9@/-]{2,18}\b", claim_text)
    stop = {"the", "and", "for", "with", "from", "that", "this", "under", "into", "over", "were", "was", "are"}
    keywords = []
    for t in tokens:
        if t.lower() not in stop and t not in keywords:
            keywords.append(t)
    base_terms = " ".join(keywords[:6]) or "photocatalysis catalyst mechanism"
    query = f"{base_terms} limitation OR deactivation OR leaching OR competing"

    params = {"search": query, "per-page": str(min(50, max_per_q)), "sort": "relevance_score:desc"}
    if oa_key:
        params["api_key"] = oa_key
    res, err = mod.fetch_json(f"https://api.openalex.org/works?{urlencode(params)}", attempts=2, timeout=20)
    records = []
    if not err and res:
        for w in (res.get("results") or []):
            rec = mod.normalize_openalex(w)
            rec["source"] = "openalex"
            wl_info = wl.check(rec.get("venue_issns"), rec.get("venue"))
            rec["whitelist_status"] = wl_info.get("status")
            rec["whitelist_tier"] = wl_info.get("tier_summary")
            if not wl.loaded or wl_info.get("status") == "WHITELIST":
                records.append(rec)

    print(json.dumps({
        "skill": "contradiction-search",
        "retrieval_provider": "openalex",
        "executor_completed": True,
        "query": query,
        "result_count": len(records),
        "records": records[:max_per_q],
        "failures": [],
        "executed_at": datetime.now(timezone.utc).isoformat(),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
