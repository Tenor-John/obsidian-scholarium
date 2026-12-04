#!/usr/bin/env python3
"""Audit four-dimensional search coverage across material, morphology, mechanism, and reaction."""
from __future__ import annotations
import importlib.util, json, sys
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
    queries = payload.get("queries") if isinstance(payload.get("queries"), dict) else {}
    max_results = int(payload.get("max_results") or 20)

    mod = load_search_mod()
    oa_key = mod.resolve_secret(root, "openalex-api-key.txt", ["OPENALEX_API_KEY"])

    dimensions = {}
    all_records = []
    for dim in ("material", "morphology", "mechanism", "reaction"):
        q = mod.sanitize_for_openalex(str(queries.get(dim) or dim))
        params = {"search": q, "per-page": str(min(25, max(5, max_results // 2))), "sort": "relevance_score:desc"}
        if oa_key:
            params["api_key"] = oa_key
        res, err = mod.fetch_json(f"https://api.openalex.org/works?{urlencode(params)}", attempts=2, timeout=20)
        recs = [mod.normalize_openalex(w) for w in ((res or {}).get("results") or [])] if not err and res else []
        for r in recs:
            r["source"] = "openalex"
            r["coverage_dimension"] = dim
        dimensions[dim] = {
            "query": q,
            "status": "covered" if recs else "sparse",
            "result_count": len(recs),
        }
        all_records.extend(recs)

    print(json.dumps({
        "skill": "four-dimensional-coverage",
        "retrieval_provider": "openalex",
        "executor_completed": True,
        "dimensions": dimensions,
        "record_count": len(all_records),
        "records": all_records[:max_results],
        "executed_at": datetime.now(timezone.utc).isoformat(),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
