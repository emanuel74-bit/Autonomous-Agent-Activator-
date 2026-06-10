# senior-review-plan-architecture-translation-2-subsystems-and-authority-map

Architecture translation from the senior-review implementation plan.

## New or strengthened subsystems

- Release artifact integrity authority
- Runtime environment/bootstrap contract
- Production enforcement policy
- Authoritative mission controller as event/state machine
- Route contract v2
- Validation result contract v2
- Evidence strength model
- Executable dry-run certification
- Context bundle enforcement
- Prompt contract separation
- Validation suite decomposition
- Adapter capability certification
- Score decision enforcement
- Revision loop hardening
- Report truth hardening
- Telemetry/replayability
- Prompt corpus optimization

## Authority map

### YAML owns

- Policies
- Schemas
- Route metadata
- Lifecycle definitions
- Agent contracts
- Enforcement configuration

### Mission controller owns

- State
- Legal transitions
- Preconditions
- Journal/checkpoint validity
- Interruption recovery
- Production-mode advancement

### Routes/scripts own

- Validation
- Artifact generation
- Evidence collection
- Scoring enforcement
- Report generation
- Environment checks
- Certification execution

### Claude/Alpha may

- Coordinate
- Reason
- Edit
- Propose
- Invoke approved routes
- Summarize evidence

### Claude/Alpha must not

- Manually advance phases
- Author official transition/report artifacts
- Bypass route contracts
- Decide warnings are acceptable in production
- Invent evidence
- Certify missions
