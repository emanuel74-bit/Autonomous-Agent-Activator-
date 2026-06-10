# senior-review-plan-foundation-phases-4-release-runtime-enforcement-controller

Detailed implementation plan for foundational phases 1–4.

## Phase 1 — Release artifact integrity authority

Create release/package/portability YAML policies, schemas for release manifests and validation results, scripts:

- `validate-release-artifact.ts`
- `generate-release-manifest.ts`
- `compare-release-manifest.ts`

Routes:

- `validate_release_artifact`
- `generate_release_manifest`
- `compare_release_manifest`

Detect:

- Forbidden bundled `node_modules`
- Platform-specific binaries
- Undeclared `.claude` files
- Undeclared package locks
- Generated caches
- Local machine paths
- Manifest/validation-claim mismatch

## Phase 2 — Runtime environment/bootstrap contract

Add runtime environment/bootstrap/package-manager policies, scripts:

- `validate-runtime-environment.ts`
- `bootstrap-runtime.ts`
- `validate-package-manager-state.ts`

Routes:

- `validate_runtime_environment`
- `bootstrap_runtime`
- `validate_package_manager_state`

Verify:

- Node/npm compatibility
- OS/architecture
- tsx/esbuild platform compatibility
- Public/allowed registry
- Clean install
- Fresh route smoke execution

## Phase 3 — Universal production enforcement policy

Add central enforcement policy/resolution schemas, scripts:

- `resolve-enforcement-policy.ts`
- `validate-enforcement-policy.ts`

Routes:

- `resolve_enforcement_policy`
- `validate_enforcement_policy`

Centralize observe/warn/enforce/certify behavior across:

- Release artifact
- Runtime environment
- Route invocation/output
- Mission transition
- Gate
- Handoff
- Validation result
- Score decision
- Evidence manifest
- Report claim
- Revision loop
- Context bundle
- Telemetry replay
- Dry-run certification

## Phase 4 — Mission controller event/state-machine authority

Strengthen mission state, mission event, transition legality/precondition schemas and scripts:

- `advance-mission.ts`
- `initialize-mission.ts`
- `inspect-mission-state.ts`
- `validate-mission-event.ts`
- `validate-transition-preconditions.ts`

Convert advancement from requested-phase behavior to event intake with:

- Current state hash
- Event type
- Actor
- Route ID
- Precondition results
- Transition legality result
- Journal append result
- Checkpoint hash

Forbidden patterns:

- Direct phase set
- Requested phase as authority
- Manual gate pass
- Manual handoff creation
- Manual revision decision
- Report generation without evidence manifest
