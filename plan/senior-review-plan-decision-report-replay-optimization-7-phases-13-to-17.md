# senior-review-plan-decision-report-replay-optimization-7-phases-13-to-17

Detailed implementation plan for phases 13–17.

## Phase 13 — Score decision enforcement

Move score vectors from advisory/observe mode into deterministic pass/block/revision behavior using mission-mode-aware thresholds.

Strengthen:

- `evaluate-score-decision.ts`

Add:

- `validate-score-vector.ts`
- `enforce-score-decision.ts`

Routes:

- `evaluate_score_decision`
- `validate_score_vector`
- `enforce_score_decision`

Score dimensions:

- Deterministic execution
- Workflow integrity
- Source truth
- Architecture quality
- Evidence quality
- Report truth
- Context survivability
- Adapter confidence

Outputs:

- Pass
- Pass with warnings
- Revision required
- Blocked

## Phase 14 — Revision loop hardening

Enforce retry budgets, failure fingerprints, no-progress detection, and escalation using policies for revision loop control and failure fingerprints.

Scripts/routes:

- `analyze-revision-loop.ts`
- `enforce-revision-budget.ts`
- `detect-no-progress.ts`
- `analyze_revision_loop`
- `enforce_revision_budget`
- `detect_no_progress`

Rules:

- Same fingerprint retry limit
- Total phase retry limit
- No-progress blocks after threshold
- New fingerprint resets only specific counter
- Blocked revision requires reported reason

## Phase 15 — Report truth hardening

Validate every report claim against route provenance, evidence strength, validation results, score decisions, and certification status.

Strengthen:

- `generate-final-report.ts`

Add:

- `validate-report-claims.ts`
- `validate-report-truth.ts`

Routes:

- `generate_final_report`
- `validate_report_claims`
- `validate_report_truth`

Forbidden report patterns:

- Production-ready without certification
- Deterministic without replay/certification
- Validated without validation result
- Fixed without source/test evidence
- Passed without gate/score/validation evidence

## Phase 16 — Runtime telemetry and replayability

Record and replay route, validation, transition, context bundle, score, evidence, report, and revision events.

Add runtime-event/replay schemas, scripts:

- `record-runtime-event.ts`
- `replay-mission.ts`
- `validate-replay-result.ts`

Routes:

- `record_runtime_event`
- `replay_mission`
- `validate_replay_result`

Replay requires:

- Same initial state hash
- Same route inputs
- Same policy resolution
- Same context bundle hash
- Same validation decisions
- Same transition decisions
- Deterministic difference reports

## Phase 17 — Prompt corpus optimization and semantic compression

Perform semantic-preserving prompt optimization only after runtime authority/replay are enforced.

Add semantic compression and retrieval-anchor policies, scripts:

- `analyze-prompt-corpus.ts`
- `validate-semantic-equivalence.ts`
- `validate-retrieval-anchors.ts`

Routes:

- `analyze_prompt_corpus`
- `validate_semantic_equivalence`
- `validate_retrieval_anchors`

Allowed changes:

- Remove duplicate wording
- Normalize headings
- Split catalog from executable contract
- Replace soft wording with deterministic language only where meaning is unchanged
- Add retrieval anchors
- Generate compiled bundles

Forbidden changes:

- Route ID changes
- Authority model changes
- Behavior changes
- Threshold changes
- Artifact path changes
- Contract weakening
