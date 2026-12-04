#!/usr/bin/env python3
"""Automated regression & adversarial counter-example tests for evidence-index Q1-Q4."""
from __future__ import annotations

import json
import tempfile
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_evidence_index as builder
import query_evidence_index as q


class EvidenceIndexRegressionTests(unittest.TestCase):
    def test_index_discovers_new_runs_and_excludes_other_vaults(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            vault = root / "vault"
            vault.mkdir()
            for name, workspace in [("old", vault), ("new", vault), ("other", root / "other"), ("unknown", None)]:
                (root / f"{name}.state.json").write_text(json.dumps(
                    {"v3": {"runId": name, "steps": {}}}), encoding="utf-8")
                (root / f"{name}.json").write_text(json.dumps(
                    {"workspace": str(workspace) if workspace else None}), encoding="utf-8")
            (root / "broken.state.json").write_text("{", encoding="utf-8")
            index = builder.build_index(vault, root, current_vault_only=True)
            self.assertEqual(set(index["run_ids"]), {"old", "new"})
            self.assertEqual({i["reason"] for i in index["skipped_runs"]},
                             {"workspace_unknown", "invalid_pipeline_state"})

    def test_q1_counter_example_sample_isolation_and_unbound(self):
        synth_idx = {
            "run_ids": ["run-1"],
            "papers": {"doi:10.1000/test": {"title": "Test Paper", "doi": "10.1000/test", "runs": {}}},
            "samples": {
                "run-1::doi:10.1000/test::S1": {
                    "run_id": "run-1", "paper_key": "doi:10.1000/test", "sample_id": "S1",
                    "label": "Sample A (characterized)", "aliases": [], "architecture_type": "core-shell",
                    "run_verdict_status": "needs_manual_review", "evidence_uids": ["ev-a"],
                },
                "run-1::doi:10.1000/test::S2": {
                    "run_id": "run-1", "paper_key": "doi:10.1000/test", "sample_id": "S2",
                    "label": "Sample B (activity)", "aliases": [], "architecture_type": "core-shell",
                    "run_verdict_status": "needs_manual_review", "evidence_uids": ["ev-b"],
                },
            },
            "evidences": [
                {"evidence_uid": "ev-a", "run_id": "run-1", "paper_key": "doi:10.1000/test", "binding_level": "sample", "kind": "figure", "constraint_id": "arch", "claim": "Sample A TEM confirms core-shell", "locator": "[p3]", "quote": "TEM of Sample A", "jump_check": {}},
                {"evidence_uid": "ev-b", "run_id": "run-1", "paper_key": "doi:10.1000/test", "binding_level": "sample", "kind": "structure", "constraint_id": "goal", "claim": "Sample B HER activity 5.0 umol/mg/h", "locator": "[p5]", "quote": "Activity of Sample B", "jump_check": {}},
                {"evidence_uid": "ev-u", "run_id": "run-1", "paper_key": "doi:10.1000/test", "binding_level": "paper_unbound", "kind": "structure", "constraint_id": "goal", "claim": "Unbound catalyst stability claim", "locator": "[p6]", "quote": "Stability was high", "jump_check": {}},
            ],
        }
        res = q.q1_sample_evidence(synth_idx)
        self.assertEqual(res["matched_samples"], 2)
        self.assertEqual(res["paper_level_unbound_count"], 1)
        self.assertEqual(res["binding_rate"], "2/3")
        by_sid = {s["sample_id"]: s for s in res["samples"]}
        self.assertEqual(len(by_sid["S1"]["evidences"]), 1)
        self.assertEqual(by_sid["S1"]["evidences"][0]["evidence_uid"], "ev-a")
        self.assertEqual(by_sid["S2"]["evidences"][0]["evidence_uid"], "ev-b")

    def test_q3_temperature_extraction_ignores_figure_labels(self):
        conditions, _, _ = builder.extract_conditions_and_units("Figure 1c shows the sample at 1C.")
        self.assertNotIn("temperature", conditions)

        conditions, _, _ = builder.extract_conditions_and_units(
            "Measured at 25 \u00b0C and 40\u2103, then at 298 K and room temperature."
        )
        self.assertEqual(conditions["temperature"], ["25 \u00b0C", "40\u2103", "298 K", "room temperature"])

    def test_q3_counter_example_no_cross_measurement_pooling_and_conflict(self):
        # Trap 1: Same sample has conditions in ev-1 and units in ev-2 -> must NOT be complete!
        c1, u1, n1 = builder.extract_conditions_and_units("Visible light 420 nm in MeOH for 4 h")
        c2, u2, n2 = builder.extract_conditions_and_units("H2 rate 4.5 umol mg-1 h-1 per Au")
        synth_idx = {
            "papers": {"p1": {"title": "P1", "doi": "10.1/p1"}},
            "samples": {
                "s1": {"run_id": "r1", "paper_key": "p1", "sample_id": "S1", "label": "Au@CeO2", "architecture_type": "core-shell", "run_verdict_status": "structure_verified", "evidence_uids": ["ev1", "ev2"]},
            },
            "evidences": [
                {"evidence_uid": "ev1", "locator": "[p2]", "conditions": c1, "units": u1, "normalization_basis": n1},
                {"evidence_uid": "ev2", "locator": "[p4]", "conditions": c2, "units": u2, "normalization_basis": n2},
            ],
        }
        q3 = q.q3_architecture_comparison(synth_idx)
        self.assertEqual(q3["core_shell_samples"][0]["comparability_status"], "字段缺失")

        # Trap 2: Two complete measurements with conflicting substrates -> 条件明确不一致
        m1 = q._measurement_completeness({"evidence_uid": "m1", "locator": "[p3]", "conditions": {"electrolyte_or_sacrificial": ["MeOH"], "wavelength": ["420 nm"]}, "units": ["4.0 umol/mg/h"], "normalization_basis": "per_Au"})
        m2 = q._measurement_completeness({"evidence_uid": "m2", "locator": "[p5]", "conditions": {"electrolyte_or_sacrificial": ["benzyl alcohol"], "wavelength": ["420 nm"]}, "units": ["108 h-1"], "normalization_basis": "per_Au"})
        pair_verdict = q.compare_measurement_pair(m1, m2, "core-shell", "supported")
        self.assertEqual(pair_verdict["status"], "条件明确不一致")

    def test_q4_counter_example_audit_vs_plan_and_contradiction_exclusion(self):
        synth_idx = {
            "search_scopes": {
                "r-audit-miss": {
                    "topic": "electro", "query": "Au AND electrocatal*", "validate_status": "ok",
                    "search_audits": [{"executor_completed": True, "query": "Au AND photocatal*"}],
                },
                "r-contradiction-only": {
                    "topic": "electro", "query": "Au AND electrocatal*", "validate_status": "ok",
                    "search_audits": [{"executor_completed": True, "query": "Au AND electrocatal*"}],
                },
            },
            "papers": {
                "p1": {"runs": {"r-audit-miss": {"validate_status": "ok", "status": "structure_verified"}, "r-contradiction-only": {"validate_status": "ok", "status": "structure_verified"}}},
            },
            "evidences": [
                {"run_id": "r-contradiction-only", "paper_key": "p1", "kind": "contradiction", "claim": "electrocatalysis failed", "quote": "no electrocatalytic OER activity"},
            ],
        }
        q4 = q.q4_scope_and_gaps(synth_idx)
        by_run = {sc["run_id"]: sc for sc in q4["run_scopes"]}
        self.assertEqual(by_run["r-audit-miss"]["gap_classification"], "检索式未覆盖")
        self.assertEqual(by_run["r-contradiction-only"]["evidence_text_keyword_hits"], 1)
        self.assertEqual(by_run["r-contradiction-only"]["verified_supporting_evidence_count"], 0)
        self.assertEqual(by_run["r-contradiction-only"]["gap_classification"], "已核验范围内未发现符合条件的证据")


if __name__ == "__main__":
    unittest.main(verbosity=2)
