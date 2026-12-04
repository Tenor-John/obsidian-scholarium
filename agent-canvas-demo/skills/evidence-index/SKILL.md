---
name: evidence-index
description: Build a read-only cross-pipeline evidence index from Pipeline v3 state files and run deterministic Q1-Q4 provenance queries without LLM calls.
---

# Evidence Index & Deterministic Queries (v1)

- `scripts/build_evidence_index.py`: Merges Pipeline v3 `*.state.json` runs into `literature/evidence-index.json` while keeping stable Paper identity, per-run Sample references, per-run validation verdicts, and locator-anchored Evidence separate.
- `scripts/query_evidence_index.py`: Executes predefined deterministic queries Q1–Q4 against `literature/evidence-index.json`.
