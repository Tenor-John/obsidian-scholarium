---
name: citation-expansion
description: Expand seed records via OpenAlex forward and backward citation graphs with strict journal whitelist verification.
---

# Citation Expansion (`citation-expansion`)

Expands a seed set of deduplicated candidate papers (`seeds`) via 1-hop backward (`referenced_works`) and forward (`cites`) citation graphs on OpenAlex, applies journal whitelist filtering, and returns normalized records with `citation_relation`, `citation_seed_id`, and `citation_seed_ids`.
