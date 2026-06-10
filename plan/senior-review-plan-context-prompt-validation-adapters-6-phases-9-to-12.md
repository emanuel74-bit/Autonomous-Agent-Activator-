# senior-review-plan-context-prompt-validation-adapters-6-phases-9-to-12

Detailed implementation plan for phases 9–12.

## Phase 9 — Context bundle enforcement

Require generated, scoped, hash-linked context bundles before production phase execution.

Create context bundle and retrieval trace policies, scripts:

- `generate-context-bundle.ts`
- `validate-context-bundle.ts`
- `validate-retrieval-trace.ts`

Routes:

- `generate_context_bundle`
- `validate_context_bundle`
- `validate_retrieval_trace`

Bundle fields:

- Mission ID
- Phase ID
- Agent ID
- Allowed files
- Included contracts/routes
- Excluded files
- Source hashes
- Bundle hash
- Retrieval trace
- Invalidation rules

Stale bundles block production mode.

## Phase 10 — Prompt contract separation

Separate YAML content into:

- Purpose
- Authority boundary
- Required inputs
- Allowed outputs
- Forbidden actions
- Required routes
- Completion condition
- Examples
- References

Add prompt contract/content-type policies, scripts:

- `validate-prompt-contract.ts`
- `classify-prompt-content.ts`

Routes:

- `validate_prompt_contract`
- `classify_prompt_content`

Standardize high-risk entrypoints first:

- `CLAUDE.md`
- `.claude/agents/*`
- `.claude/skills/*`
- Executor routes
- Mission controller conventions
- Report/evidence conventions

## Phase 11 — Validation suite decomposition

Reduce `verify-scripts.ts` concentration risk by making it an orchestrator only and moving domain logic into focused validators for:

- Route inventory
- Script executability
- Schema conformance
- Artifact paths
- Route outputs
- Release artifact
- Runtime environment
- Certification fixtures

Each focused validator emits validation result v2 and timing telemetry.

## Phase 12 — Adapter capability certification

Certify language/framework adapters by declared capabilities, fixtures, output schemas, and evidence quality.

Add adapter capability/certification policies, scripts:

- `certify-adapter.ts`
- `validate-adapter-capabilities.ts`
- `validate-adapter-evidence.ts`

Routes:

- `certify_adapter`
- `validate_adapter_capabilities`
- `validate_adapter_evidence`

Adapter capability fields:

- Adapter ID/type
- Supported file kinds
- Supported symbol extraction
- Supported dependency edges
- Supported architecture signals
- Unsupported capabilities
- Confidence level
- Fixtures
- Certification status

TypeScript fixtures should cover:

- Imports/exports
- Classes/interfaces
- Dependency edges
- Syntax errors

NestJS fixtures should cover:

- Modules
- Controllers
- Providers
- Constructor injection
- Decorators
