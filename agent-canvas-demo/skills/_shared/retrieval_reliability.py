#!/usr/bin/env python3
"""Unified HTTP reliability, rate-limiting, circuit-breaker, cache, and status contract for Scholarium retrieval skills.

Single source of truth for bottom-layer network retries so upper layers (Bridge / main.js) never multiply retries
and never mistake HTTP/network/parse/auth/quota failures for legitimate empty search results.
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import re
import socket
import tempfile
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener

# Unified retrieval status contract (P0.1)
STATUS_SUCCESS = "success"
STATUS_SUCCESS_EMPTY = "success_empty"
STATUS_PARTIAL_SUCCESS = "partial_success"
STATUS_RATE_LIMITED = "rate_limited"
STATUS_NETWORK_ERROR = "network_error"
STATUS_TIMEOUT = "timeout"
STATUS_QUOTA_EXHAUSTED = "quota_exhausted"
STATUS_AUTH_ERROR = "auth_error"
STATUS_INVALID_QUERY = "invalid_query"
STATUS_PARSE_ERROR = "parse_error"
STATUS_PROVIDER_UNAVAILABLE = "provider_unavailable"

ALL_FAILURE_STATUSES = {
    STATUS_RATE_LIMITED,
    STATUS_NETWORK_ERROR,
    STATUS_TIMEOUT,
    STATUS_QUOTA_EXHAUSTED,
    STATUS_AUTH_ERROR,
    STATUS_INVALID_QUERY,
    STATUS_PARSE_ERROR,
    STATUS_PROVIDER_UNAVAILABLE,
}

# Per-provider min interval (seconds) & circuit breaker thresholds (P0.2)
PROVIDER_POLICIES = {
    "openalex": {"min_interval_keyed": 0.22, "min_interval_anon": 0.60, "cb_threshold": 4, "cb_cooldown": 45.0},
    "crossref": {"min_interval_keyed": 0.35, "min_interval_anon": 0.40, "cb_threshold": 4, "cb_cooldown": 45.0},
    "semantic-scholar": {"min_interval_keyed": 0.65, "min_interval_anon": 1.25, "cb_threshold": 3, "cb_cooldown": 60.0},
    "pubmed": {"min_interval_keyed": 0.15, "min_interval_anon": 0.40, "cb_threshold": 4, "cb_cooldown": 45.0},
    "scopus": {"min_interval_keyed": 0.40, "min_interval_anon": 0.60, "cb_threshold": 4, "cb_cooldown": 60.0},
}


def _state_dir(root: Path | None = None) -> Path:
    env_dir = os.environ.get("SCHOLARIUM_HTTP_STATE_DIR", "").strip()
    if env_dir:
        p = Path(env_dir)
    else:
        p = Path(tempfile.gettempdir()) / "scholarium-http-reliability"
    p.mkdir(parents=True, exist_ok=True)
    return p


def redact_secrets(text: str | None, extra_secrets: list[str] | None = None) -> str:
    if not text:
        return ""
    out = str(text)
    out = re.sub(r"([?&](?:api_key|apikey|key|token|access_token)=)[^&\s\"']+", r"\1***REDACTED***", out, flags=re.I)
    out = re.sub(r"((?:x-api-key|x-els-apikey|authorization)\s*[:=]\s*)[^\s,;\"']+", r"\1***REDACTED***", out, flags=re.I)
    for sec in (extra_secrets or []):
        if sec and len(sec.strip()) >= 6:
            out = out.replace(sec.strip(), "***REDACTED***")
    return out


def redact_url(url: str) -> str:
    try:
        parts = urlsplit(url)
        q = [(k, ("***REDACTED***" if k.lower() in {"api_key", "apikey", "key", "token"} else v)) for k, v in parse_qsl(parts.query, keep_blank_values=True)]
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(q), parts.fragment))
    except Exception:
        return redact_secrets(url)


def safe_load_input_text(raw: str) -> str:
    """Safely load text or JSON from argv without triggering Windows Path.exists() WinError 206 on long strings."""
    s = (raw or "").strip()
    if not s:
        return ""
    if s.startswith(("{", "[", "(")) or "\n" in s or "\r" in s or len(s) > 480:
        return s.lstrip("\ufeff")
    try:
        p = Path(s)
        if p.exists() and p.is_file():
            return p.read_text(encoding="utf-8").strip().lstrip("\ufeff")
    except OSError:
        return s
    except Exception:
        return s
    return s


def safe_load_json_payload(raw: str) -> tuple[dict | None, str | None]:
    txt = safe_load_input_text(raw)
    if not txt:
        return {}, None
    try:
        obj = json.loads(txt)
        return (obj if isinstance(obj, dict) else {"data": obj}), None
    except Exception as e:
        return None, f"invalid input JSON: {e}"


def parse_retry_after(header_val: str | None, max_wait: float = 45.0) -> float | None:
    if not header_val:
        return None
    s = str(header_val).strip()
    try:
        val = float(s)
        return max(0.5, min(max_wait, val))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(s)
        delta = dt.timestamp() - time.time()
        return max(0.5, min(max_wait, delta))
    except Exception:
        return None


def classify_http_failure(code: int, body: str) -> str:
    b = (body or "").lower()
    if code == 402 or ("quota" in b and code in (403, 429)) or "creditsrequired" in b or "insufficient_quota" in b:
        return STATUS_QUOTA_EXHAUSTED
    if code == 429:
        return STATUS_RATE_LIMITED
    if code in (401, 403):
        return STATUS_AUTH_ERROR
    if code in (400, 422):
        if "api key" in b and "invalid" in b:
            return STATUS_AUTH_ERROR
        return STATUS_INVALID_QUERY
    if code >= 500:
        return STATUS_PROVIDER_UNAVAILABLE
    return STATUS_NETWORK_ERROR


def _load_provider_state(state_file: Path) -> dict:
    try:
        if state_file.exists():
            return json.loads(state_file.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {"last_req_ts": 0.0, "consecutive_failures": 0, "circuit_open_until": 0.0, "half_open_probe": False}


def _save_provider_state(state_file: Path, state: dict) -> None:
    try:
        tmp = state_file.with_suffix(f".tmp.{os.getpid()}")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        tmp.replace(state_file)
    except Exception:
        pass


def _throttle_and_check_circuit(provider: str, has_key: bool, state_dir: Path) -> tuple[bool, str | None]:
    policy = PROVIDER_POLICIES.get(provider, {"min_interval_keyed": 0.3, "min_interval_anon": 0.6, "cb_threshold": 4, "cb_cooldown": 45.0})
    sfile = state_dir / f"provider_{re.sub(r'[^a-z0-9_-]', '_', provider.lower())}.json"
    state = _load_provider_state(sfile)
    now = time.time()
    open_until = float(state.get("circuit_open_until") or 0.0)
    if open_until > now:
        rem = round(open_until - now, 1)
        return False, f"circuit breaker open for {provider} ({rem}s remaining after {state.get('consecutive_failures', 0)} consecutive failures)"
    if open_until > 0 and now >= open_until:
        # Half-open recovery probe allowed!
        state["half_open_probe"] = True
    min_iv = policy["min_interval_keyed"] if has_key else policy["min_interval_anon"]
    elapsed = now - float(state.get("last_req_ts") or 0.0)
    if elapsed < min_iv:
        time.sleep(min_iv - elapsed + random.uniform(0.01, 0.06))
    state["last_req_ts"] = time.time()
    _save_provider_state(sfile, state)
    return True, None


def _record_provider_outcome(provider: str, succeeded: bool, status_code: str, state_dir: Path) -> None:
    policy = PROVIDER_POLICIES.get(provider, {"cb_threshold": 4, "cb_cooldown": 45.0})
    sfile = state_dir / f"provider_{re.sub(r'[^a-z0-9_-]', '_', provider.lower())}.json"
    state = _load_provider_state(sfile)
    if succeeded:
        state["consecutive_failures"] = 0
        state["circuit_open_until"] = 0.0
        state["half_open_probe"] = False
    else:
        # Only trip circuit breaker on provider/rate/network/timeout faults, not invalid_query
        if status_code in {STATUS_RATE_LIMITED, STATUS_PROVIDER_UNAVAILABLE, STATUS_TIMEOUT, STATUS_NETWORK_ERROR}:
            fails = int(state.get("consecutive_failures") or 0) + 1
            state["consecutive_failures"] = fails
            if fails >= policy["cb_threshold"] or state.get("half_open_probe"):
                state["circuit_open_until"] = time.time() + float(policy["cb_cooldown"])
                state["half_open_probe"] = False
    _save_provider_state(sfile, state)


def _check_fault_injection(provider: str, url: str) -> dict | None:
    """Deterministic fault injection hook for P2 verification (active ONLY when SCHOLARIUM_FAULT_INJECT is set)."""
    raw = os.environ.get("SCHOLARIUM_FAULT_INJECT", "").strip()
    if not raw:
        return None
    try:
        spec = json.loads(raw) if raw.startswith("{") else {"mode": raw}
    except Exception:
        spec = {"mode": raw}
    target_prov = str(spec.get("provider") or "all").lower()
    if target_prov not in ("all", provider.lower()):
        return None
    url_match = str(spec.get("url_contains") or "")
    if url_match and url_match not in url:
        return None
    return spec


def reliable_request(
    provider: str,
    url: str,
    *,
    headers: dict | None = None,
    executed_query: str = "",
    has_key: bool = False,
    expect_format: str = "json",
    max_attempts: int = 3,
    timeout: float = 25.0,
    base_delay: float = 1.5,
    cache_ttl_sec: int = 1800,
    extra_secrets: list[str] | None = None,
    page_info: dict | None = None,
) -> tuple[object | None, dict]:
    """Execute an HTTP GET with unified rate limiting, backoff+jitter, Retry-After, circuit breaker, cache, and full telemetry.

    Returns (parsed_payload_or_bytes, call_telemetry_dict).
    Never raises; never swallows errors into an unmarked empty list.
    """
    t0 = time.time()
    sdir = _state_dir()
    redacted_u = redact_url(url)
    use_cache = os.environ.get("SCHOLARIUM_DISABLE_CACHE", "").strip() != "1" and not os.environ.get("SCHOLARIUM_FAULT_INJECT")
    cache_key = hashlib.sha256(f"{provider}|{expect_format}|{redacted_u}".encode("utf-8")).hexdigest()[:24]
    cache_file = sdir / f"cache_{cache_key}.json"

    if use_cache and cache_ttl_sec > 0 and cache_file.exists():
        try:
            cached_obj = json.loads(cache_file.read_text(encoding="utf-8"))
            if time.time() - float(cached_obj.get("ts") or 0) <= cache_ttl_sec:
                payload = cached_obj.get("payload")
                if expect_format == "bytes" and isinstance(payload, str):
                    payload = payload.encode("utf-8")
                return payload, {
                    "database": provider,
                    "executed_query": executed_query,
                    "request_url": redacted_u,
                    "http_status": 200,
                    "status": cached_obj.get("status") or STATUS_SUCCESS,
                    "error_type": None,
                    "error_message": None,
                    "retry_count": 0,
                    "retry_after_sec": None,
                    "elapsed_ms": int((time.time() - t0) * 1000),
                    "page_info": page_info,
                    "cached": True,
                }
        except Exception:
            pass

    # Fault injection hook (P2 testing)
    inj = _check_fault_injection(provider, url)
    if inj:
        mode = str(inj.get("mode") or "")
        if mode == "429":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": 429, "status": STATUS_RATE_LIMITED, "error_type": "HTTPError", "error_message": "HTTP 429 Too Many Requests (injected)", "retry_count": max_attempts - 1, "retry_after_sec": 5.0, "elapsed_ms": 12, "page_info": page_info, "cached": False}
        if mode in ("502", "503", "504"):
            code = int(mode)
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": code, "status": STATUS_PROVIDER_UNAVAILABLE, "error_type": "HTTPError", "error_message": f"HTTP {code} Service Unavailable (injected)", "retry_count": max_attempts - 1, "retry_after_sec": None, "elapsed_ms": 15, "page_info": page_info, "cached": False}
        if mode == "dns_error":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": None, "status": STATUS_NETWORK_ERROR, "error_type": "DNSFailure", "error_message": "getaddrinfo failed (injected DNS failure)", "retry_count": max_attempts - 1, "retry_after_sec": None, "elapsed_ms": 10, "page_info": page_info, "cached": False}
        if mode == "timeout":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": None, "status": STATUS_TIMEOUT, "error_type": "TimeoutError", "error_message": f"request timed out after {timeout}s (injected)", "retry_count": max_attempts - 1, "retry_after_sec": None, "elapsed_ms": int(timeout * 1000), "page_info": page_info, "cached": False}
        if mode == "empty_200":
            empty_payload = {"results": [], "data": [], "meta": {"count": 0}, "message": {"items": []}, "esearchresult": {"idlist": [], "count": "0"}, "search-results": {"entry": [], "opensearch:totalResults": "0"}}
            return (b"<PubmedArticleSet></PubmedArticleSet>" if expect_format == "bytes" else empty_payload), {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": 200, "status": STATUS_SUCCESS_EMPTY, "error_type": None, "error_message": None, "retry_count": 0, "retry_after_sec": None, "elapsed_ms": 8, "page_info": page_info, "cached": False}
        if mode == "invalid_json_200":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": 200, "status": STATUS_PARSE_ERROR, "error_type": "JSONDecodeError", "error_message": "HTTP 200 returned malformed JSON body (injected)", "retry_count": 0, "retry_after_sec": None, "elapsed_ms": 9, "page_info": page_info, "cached": False}
        if mode == "quota_exhausted":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": 402, "status": STATUS_QUOTA_EXHAUSTED, "error_type": "QuotaExhausted", "error_message": "API quota/credits exhausted (injected)", "retry_count": 0, "retry_after_sec": None, "elapsed_ms": 7, "page_info": page_info, "cached": False}
        if mode == "auth_error":
            return None, {"database": provider, "executed_query": executed_query, "request_url": redacted_u, "http_status": 401, "status": STATUS_AUTH_ERROR, "error_type": "AuthError", "error_message": "HTTP 401 invalid credentials (injected)", "retry_count": 0, "retry_after_sec": None, "elapsed_ms": 7, "page_info": page_info, "cached": False}

    allowed, cb_err = _throttle_and_check_circuit(provider, has_key, sdir)
    if not allowed:
        return None, {
            "database": provider,
            "executed_query": executed_query,
            "request_url": redacted_u,
            "http_status": None,
            "status": STATUS_PROVIDER_UNAVAILABLE,
            "error_type": "CircuitBreakerOpen",
            "error_message": cb_err,
            "retry_count": 0,
            "retry_after_sec": None,
            "elapsed_ms": int((time.time() - t0) * 1000),
            "page_info": page_info,
            "cached": False,
        }

    hdrs = {"User-Agent": f"Scholarium/2.2 (mailto:research-weaver@localhost) {provider}", **(headers or {})}
    last_status = STATUS_NETWORK_ERROR
    last_http_code = None
    last_err_type = "UnknownError"
    last_err_msg = ""
    last_retry_after = None
    bypass_proxy = False
    retries_used = 0

    for attempt in range(max_attempts):
        if attempt > 0:
            retries_used = attempt
        req = Request(url, headers=hdrs)
        try:
            opener = build_opener(ProxyHandler({})) if bypass_proxy else build_opener()
            with opener.open(req, timeout=timeout) as resp:
                http_code = getattr(resp, "status", 200) or 200
                raw_bytes = resp.read()
                if expect_format == "bytes":
                    _record_provider_outcome(provider, True, STATUS_SUCCESS, sdir)
                    return raw_bytes, {
                        "database": provider,
                        "executed_query": executed_query,
                        "request_url": redacted_u,
                        "http_status": http_code,
                        "status": STATUS_SUCCESS,
                        "error_type": None,
                        "error_message": None,
                        "retry_count": retries_used,
                        "retry_after_sec": last_retry_after,
                        "elapsed_ms": int((time.time() - t0) * 1000),
                        "page_info": page_info,
                        "cached": False,
                    }
                try:
                    parsed = json.loads(raw_bytes.decode("utf-8"))
                except Exception as pe:
                    _record_provider_outcome(provider, False, STATUS_PARSE_ERROR, sdir)
                    return None, {
                        "database": provider,
                        "executed_query": executed_query,
                        "request_url": redacted_u,
                        "http_status": http_code,
                        "status": STATUS_PARSE_ERROR,
                        "error_type": "JSONDecodeError",
                        "error_message": redact_secrets(f"HTTP {http_code} invalid JSON: {pe}", extra_secrets),
                        "retry_count": retries_used,
                        "retry_after_sec": last_retry_after,
                        "elapsed_ms": int((time.time() - t0) * 1000),
                        "page_info": page_info,
                        "cached": False,
                    }
                _record_provider_outcome(provider, True, STATUS_SUCCESS, sdir)
                if use_cache and cache_ttl_sec > 0:
                    try:
                        cache_file.write_text(json.dumps({"ts": time.time(), "status": STATUS_SUCCESS, "payload": parsed}, ensure_ascii=False), encoding="utf-8")
                    except Exception:
                        pass
                return parsed, {
                    "database": provider,
                    "executed_query": executed_query,
                    "request_url": redacted_u,
                    "http_status": http_code,
                    "status": STATUS_SUCCESS,
                    "error_type": None,
                    "error_message": None,
                    "retry_count": retries_used,
                    "retry_after_sec": last_retry_after,
                    "elapsed_ms": int((time.time() - t0) * 1000),
                    "page_info": page_info,
                    "cached": False,
                }
        except HTTPError as he:
            last_http_code = he.code
            body = ""
            try:
                body = he.read().decode("utf-8", errors="ignore")[:400]
            except Exception:
                pass
            if not bypass_proxy and ("costUsd" in body or "creditsRequired" in body):
                bypass_proxy = True
                continue
            last_status = classify_http_failure(he.code, body)
            last_err_type = f"HTTP_{he.code}"
            last_err_msg = redact_secrets(f"HTTP {he.code} from {provider}: {body or he.reason}", extra_secrets)
            ra = parse_retry_after(he.headers.get("Retry-After") if he.headers else None)
            if ra is not None:
                last_retry_after = ra
            # Non-retryable HTTP errors exit immediately (no pointless retries!)
            if last_status in {STATUS_AUTH_ERROR, STATUS_INVALID_QUERY, STATUS_QUOTA_EXHAUSTED}:
                break
            if attempt + 1 < max_attempts:
                wait = ra if ra is not None else (base_delay * (2 ** attempt) + random.uniform(0.1, 0.6))
                if provider == "semantic-scholar" and he.code == 429 and ra is None:
                    wait = [4.0, 10.0, 20.0][min(attempt, 2)] + random.uniform(0.1, 0.5)
                time.sleep(min(45.0, wait))
                continue
        except (TimeoutError, socket.timeout) as te:
            last_http_code = None
            last_status = STATUS_TIMEOUT
            last_err_type = "TimeoutError"
            last_err_msg = redact_secrets(f"timeout calling {provider}: {te}", extra_secrets)
            if attempt + 1 < max_attempts:
                time.sleep(base_delay * (2 ** attempt) + random.uniform(0.1, 0.5))
                continue
        except URLError as ue:
            last_http_code = None
            reason_str = str(ue.reason)
            if isinstance(ue.reason, (TimeoutError, socket.timeout)) or "timed out" in reason_str.lower():
                last_status = STATUS_TIMEOUT
                last_err_type = "TimeoutError"
            elif isinstance(ue.reason, socket.gaierror) or "getaddrinfo" in reason_str.lower() or "name or service not known" in reason_str.lower():
                last_status = STATUS_NETWORK_ERROR
                last_err_type = "DNSFailure"
            else:
                last_status = STATUS_NETWORK_ERROR
                last_err_type = "URLError"
            last_err_msg = redact_secrets(f"network error calling {provider}: {reason_str}", extra_secrets)
            if attempt + 1 < max_attempts:
                time.sleep(base_delay * (2 ** attempt) + random.uniform(0.1, 0.5))
                continue
        except Exception as exc:
            last_http_code = None
            last_status = STATUS_NETWORK_ERROR
            last_err_type = type(exc).__name__
            last_err_msg = redact_secrets(f"unexpected error calling {provider}: {exc}", extra_secrets)
            if attempt + 1 < max_attempts:
                time.sleep(base_delay * (2 ** attempt) + random.uniform(0.1, 0.5))
                continue

    _record_provider_outcome(provider, False, last_status, sdir)
    return None, {
        "database": provider,
        "executed_query": executed_query,
        "request_url": redacted_u,
        "http_status": last_http_code,
        "status": last_status,
        "error_type": last_err_type,
        "error_message": last_err_msg,
        "retry_count": retries_used,
        "retry_after_sec": last_retry_after,
        "elapsed_ms": int((time.time() - t0) * 1000),
        "page_info": page_info,
        "cached": False,
    }


def aggregate_provider_status(calls: list[dict], record_count: int) -> tuple[str, list[str]]:
    """Aggregate multiple provider call telemetries into a unified manifest status & error summary."""
    if not calls:
        return (STATUS_SUCCESS if record_count > 0 else STATUS_SUCCESS_EMPTY), []
    ok_calls = [c for c in calls if c.get("status") in (STATUS_SUCCESS, STATUS_SUCCESS_EMPTY)]
    fail_calls = [c for c in calls if c.get("status") in ALL_FAILURE_STATUSES]
    errors = [f"{c.get('database')}[{c.get('status')}]: {c.get('error_message')}" for c in fail_calls if c.get("error_message")]
    if not fail_calls:
        return (STATUS_SUCCESS if record_count > 0 else STATUS_SUCCESS_EMPTY), []
    if ok_calls or record_count > 0:
        return STATUS_PARTIAL_SUCCESS, errors
    # All calls failed: pick the most specific primary failure status
    statuses = [c.get("status") for c in fail_calls]
    for prio in (
        STATUS_QUOTA_EXHAUSTED,
        STATUS_AUTH_ERROR,
        STATUS_INVALID_QUERY,
        STATUS_RATE_LIMITED,
        STATUS_TIMEOUT,
        STATUS_PARSE_ERROR,
        STATUS_PROVIDER_UNAVAILABLE,
        STATUS_NETWORK_ERROR,
    ):
        if prio in statuses:
            return prio, errors
    return STATUS_NETWORK_ERROR, errors
