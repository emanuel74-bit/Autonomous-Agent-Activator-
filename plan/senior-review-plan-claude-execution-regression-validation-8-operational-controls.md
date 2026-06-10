# senior-review-plan-claude-execution-regression-validation-8-operational-controls

Claude Code execution, regression protection, and validation strategy from the senior-review implementation plan.

## Claude execution strategy

Execute one phase per Claude Code mission.

Split these phases into sub-missions:

- Phase 4
- Phase 8
- Phase 15
- Phase 16

Avoid:

- Implementing multiple authority layers in one mission
- Editing prompt corpus before runtime enforcement
- Removing legacy compatibility before validation fixtures pass

## Recommended chunk sizes

### Small chunks

Scope: 3–8 files.

Use for:

- Schemas
- Routes
- Isolated validators

### Medium chunks

Scope: 8–20 files.

Use for:

- Route contract migrations
- Mission-controller changes

### Large chunks

Avoid unless only diagnostics/reporting.

## Required checkpoint after each chunk

- Package snapshot
- Route inventory snapshot
- YAML parse validation
- Executor route validation
- Script verification
- Changed file list
- Generated artifact inventory
- Regression fixture result

## Execution order per chunk

1. Inspect package
2. Generate route inventory
3. Add schema
4. Add script
5. Add route entry
6. Add fixtures
7. Run validation
8. Migrate consumers
9. Rerun full validation
10. Produce milestone package

## Validation frequency

- Run script verification after every script change
- Run route validation and smoke tests after every route change
- Run YAML parse after every YAML change
- Run relevant dry-run plus release validation after every phase

## Regression framework

Regression framework covers:

- Package integrity
- Runtime portability
- Mission authority
- Route contracts
- Validation semantics
- Evidence truth
- Dry-run certification
- Prompt retrieval
- Score decisions
- Revision loops
- Report truth
- Replayability

## Baseline validations

Baseline validations include:

- YAML parse
- Executor route inventory
- Route invocation/output contract validation
- Script executability
- Release artifact validation
- Runtime environment validation
- Mission state/transition/journal/checkpoint/resume validation
- Validation result v2
- Score vector/decision validation
- Evidence manifest/strength validation
- Claim-to-evidence validation
- Report truth validation
- Executable certification
- Replay validation
- Prompt contract validation
- Context bundle validation
- Retrieval trace validation
- Semantic equivalence validation
- Retrieval collision analysis
