# senior-review-plan-contract-validation-evidence-certification-5-phases-5-to-8

Detailed implementation plan for phases 5–8.

## Phase 5 — Universal route contract v2

Harden:

- `invoke_route`
- `validate_route_invocation`
- `validate_route_output`

Add route contract v2 and route side-effect YAML contracts plus schemas for route invocation/output v2.

Every route must declare:

- Route ID/version
- Script path
- Allowed callers
- Required/optional/forbidden inputs
- Output schema
- Artifact outputs
- Allowed write paths
- Side effects
- Required evidence
- Enforcement policy dimension
- Legacy-normalization expiration
- Production readiness

Critical migration targets:

- `initialize_mission`
- `advance_mission`
- `invoke_route`
- `validate_route_output`
- `validate_validation_result`
- `collect_evidence`
- `generate_final_report`

Production certification must reject legacy-only outputs.

## Phase 6 — Validation result contract v2

Add blocking-aware validation schemas and scripts:

- `validate-validation-result.ts`
- `normalize-validation-result.ts`
- `aggregate-validation-results.ts`

Every validation result must include:

- Validation ID
- Validator route ID
- Subject
- Status
- Severity
- Blocking boolean
- Enforcement level
- Evidence refs
- Artifact refs
- Failure codes
- Remediation hint
- Machine decision
- Timestamp
- Input hash
- Output hash

## Phase 7 — Evidence strength model

Add evidence strength and claim-strength policy, scripts:

- `classify-evidence-strength.ts`
- `validate-evidence-strength.ts`
- `validate-claim-evidence-strength.ts`

Routes:

- `classify_evidence_strength`
- `validate_evidence_strength`
- `validate_claim_evidence_strength`

Model weak/medium/strong/conclusive evidence so production-readiness claims require conclusive proof and architecture/strong claims require strong or conclusive proof.

## Phase 8 — Executable dry-run certification

Replace artifact-presence certification with real mission scenario execution through controller, routes, validators, gates, revisions, handoffs, evidence, and report generation.

Add dry-run scenario/certification schemas, scripts:

- `run-certification-scenario.ts`
- `validate-certification-result.ts`
- `replay-certification-scenario.ts`

Routes:

- `run_certification_scenario`
- `validate_certification_result`
- `replay_certification_scenario`

Minimum scenarios:

- Small greenfield feature
- Behavior-preserving refactor
- Bugfix with tests
- Architecture change with gate
- Failed validation blocks transition
- Revision loop then pass
- Revision loop no-progress blocks
- Handoff generation after gate
- Final report with evidence
- Resume after shutdown
- Illegal transition rejection
- Malformed route output rejection
- Context bundle invalidation
