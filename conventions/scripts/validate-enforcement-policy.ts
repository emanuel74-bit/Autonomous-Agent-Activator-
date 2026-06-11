import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  finish,
  getArg,
  issue,
  normalizeRelPath,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-enforcement-policy";
const ROUTE_ID = "validate_enforcement_policy";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/policy/enforcement-policy-validation.yaml";
const validationPath = ".ai/validation/validate-enforcement-policy.result.yaml";
const policyRel = "policy/conventions.enforcement-policy.yaml";
const policyPath = path.join(root, policyRel);
const inputArg = getArg("input-file") ?? ".ai/policy/enforcement-policy.yaml";
const inputPath = path.isAbsolute(inputArg) ? path.resolve(inputArg) : path.resolve(root, inputArg);
const sha256Pattern = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => entry.trim());
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function canonicalHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

let policy: JsonMap = {};
let resolution: JsonMap = {};
try {
  if (!fs.existsSync(policyPath)) add("critical", "ENFORCEMENT_POLICY_MISSING", "Universal enforcement policy contract is missing.", policyRel);
  else policy = readYamlFile(policyPath);
} catch (error) {
  add("critical", "ENFORCEMENT_POLICY_UNREADABLE", "Universal enforcement policy contract could not be parsed.", policyRel, { error: String(error) });
}
try {
  if (!fs.existsSync(inputPath)) add("critical", "ENFORCEMENT_RESOLUTION_MISSING", "Resolved enforcement policy artifact is missing.", inputArg);
  else resolution = readYamlFile(inputPath);
} catch (error) {
  add("critical", "ENFORCEMENT_RESOLUTION_UNREADABLE", "Resolved enforcement policy artifact could not be parsed.", inputArg, { error: String(error) });
}

const sections = isRecord(policy.sections) ? policy.sections : {};
const vocabulary = isRecord(sections.enforcement_level_vocabulary) ? sections.enforcement_level_vocabulary : {};
const order = stringList(vocabulary.order);
const levelRecords = isRecord(vocabulary.levels) ? vocabulary.levels : {};
const canonicalSet = new Set(order);
const ranks = new Map<string, number>();
let priorRank = -Infinity;
for (const level of order) {
  const rank = Number(isRecord(levelRecords[level]) ? levelRecords[level].rank : NaN);
  if (!Number.isFinite(rank) || rank <= priorRank) {
    add("error", "ENFORCEMENT_POLICY_LEVEL_ORDER_INVALID", "Canonical enforcement levels must have strictly increasing numeric ranks.", policyRel, { level, rank });
  }
  ranks.set(level, rank);
  priorRank = rank;
}
if (order.length !== 4 || ["observe", "warn", "enforce", "certify"].some(level => !canonicalSet.has(level))) {
  add("error", "ENFORCEMENT_POLICY_LEVELS_INCOMPLETE", "Canonical enforcement vocabulary must contain observe, warn, enforce, and certify.", policyRel);
}

const normalization = isRecord(sections.compatibility_input_normalization) ? sections.compatibility_input_normalization : {};
const aliases = isRecord(normalization.mappings) ? normalization.mappings : {};
for (const [alias, target] of Object.entries(aliases)) {
  if (!canonicalSet.has(String(target))) add("error", "ENFORCEMENT_POLICY_ALIAS_TARGET_INVALID", `Compatibility alias ${alias} targets a non-canonical level.`, policyRel);
}

const subjects = isRecord(sections.enforcement_subject_registry) ? sections.enforcement_subject_registry : {};
for (const [subject, recordValue] of Object.entries(subjects)) {
  const record = isRecord(recordValue) ? recordValue : {};
  const authority = typeof record.authority === "string" ? normalizeRelPath(record.authority) : "";
  if (!authority || !fs.existsSync(path.join(root, authority))) {
    add("error", "ENFORCEMENT_POLICY_SUBJECT_AUTHORITY_INVALID", `Enforcement subject ${subject} must reference one existing authority file.`, policyRel, { subject, authority });
  }
  if (!canonicalSet.has(String(record.default_level))) {
    add("error", "ENFORCEMENT_POLICY_SUBJECT_DEFAULT_INVALID", `Enforcement subject ${subject} has a non-canonical default level.`, policyRel);
  }
}

const invariantRecords = Array.isArray(sections.invariant_fail_closed_conditions) ? sections.invariant_fail_closed_conditions : [];
const invariantCodes = invariantRecords.filter(isRecord).map(entry => String(entry.code ?? "")).filter(Boolean);
if (new Set(invariantCodes).size !== invariantCodes.length) {
  add("error", "ENFORCEMENT_POLICY_INVARIANT_DUPLICATE", "Invariant fail-closed codes must be unique.", policyRel);
}
const knownInvariants = new Set(invariantCodes);
const certificationPolicy = isRecord(sections.certification_authorization) ? sections.certification_authorization : {};
const requiredCertificationEvidence = stringList(certificationPolicy.required_evidence);

const requiredFields = [
  "artifact", "schema_version", "generated_by", "route_id", "policy_version", "subject",
  "subject_authority", "requested_level", "resolved_level", "level_sources", "decision",
  "blocking", "invariant_fail_closed", "certification", "reasons", "evidence", "input_hash", "output_hash",
];
for (const field of requiredFields) {
  if (!(field in resolution)) add("error", "ENFORCEMENT_RESOLUTION_REQUIRED_FIELD_MISSING", `Resolved enforcement policy is missing required field ${field}.`, inputArg, { field });
}
if (resolution.artifact !== "resolved_enforcement_policy" || resolution.schema_version !== "1.0") {
  add("error", "ENFORCEMENT_RESOLUTION_SHAPE_INVALID", "Resolved enforcement policy artifact identity or schema version is invalid.", inputArg);
}
if (resolution.generated_by !== "resolve-enforcement-policy" || resolution.route_id !== "resolve_enforcement_policy") {
  add("error", "ENFORCEMENT_RESOLUTION_PROVENANCE_INVALID", "Resolved enforcement policy provenance is invalid.", inputArg);
}

const subjectRecord = typeof resolution.subject === "string" && isRecord(subjects[resolution.subject]) ? subjects[resolution.subject] : undefined;
if (!subjectRecord) add("error", "ENFORCEMENT_RESOLUTION_SUBJECT_UNKNOWN", "Resolved enforcement policy subject is not declared.", inputArg);
else if (resolution.subject_authority !== subjectRecord.authority) {
  add("error", "ENFORCEMENT_RESOLUTION_SUBJECT_AUTHORITY_MISMATCH", "Resolved subject authority does not match the policy registry.", inputArg);
}

if (!canonicalSet.has(String(resolution.resolved_level))) {
  add("error", "ENFORCEMENT_RESOLUTION_LEVEL_INVALID", "Resolved enforcement level is not canonical.", inputArg);
}
if (resolution.requested_level !== null && !canonicalSet.has(String(resolution.requested_level))) {
  add("error", "ENFORCEMENT_RESOLUTION_REQUESTED_LEVEL_INVALID", "Normalized requested level must be canonical or null.", inputArg);
}

const levelSources = Array.isArray(resolution.level_sources) ? resolution.level_sources.filter(isRecord) : [];
if (!Array.isArray(resolution.level_sources) || levelSources.length === 0) {
  add("error", "ENFORCEMENT_RESOLUTION_LEVEL_SOURCES_INVALID", "Resolved enforcement policy must contain ordered level sources.", inputArg);
}
const selectedSources = levelSources.filter(entry => entry.selected === true);
if (selectedSources.length !== 1) {
  add("error", "ENFORCEMENT_RESOLUTION_SELECTED_SOURCE_INVALID", "Exactly one enforcement level source must be selected.", inputArg);
}
let strongest: JsonMap | undefined;
for (const source of levelSources) {
  const normalized = String(source.normalized_level ?? "");
  const expectedRank = ranks.get(normalized);
  if (!canonicalSet.has(normalized) || expectedRank === undefined || source.rank !== expectedRank) {
    add("error", "ENFORCEMENT_RESOLUTION_SOURCE_INVALID", "Enforcement level source contains an invalid canonical level or rank.", inputArg, { source });
    continue;
  }
  if (!strongest || Number(source.rank) > Number(strongest.rank)) strongest = source;
}
if (strongest && resolution.resolved_level !== strongest.normalized_level) {
  add("error", "ENFORCEMENT_RESOLUTION_STRONGEST_SOURCE_MISMATCH", "Resolved enforcement level does not match the strongest applicable source.", inputArg);
}
if (strongest && (selectedSources.length !== 1 || selectedSources[0].source !== strongest.source)) {
  add("error", "ENFORCEMENT_RESOLUTION_SELECTED_SOURCE_MISMATCH", "Selected source does not match deterministic precedence.", inputArg);
}

const invariant = isRecord(resolution.invariant_fail_closed) ? resolution.invariant_fail_closed : {};
const activeInvariantCodes = stringList(invariant.codes);
for (const code of activeInvariantCodes) {
  if (!knownInvariants.has(code)) add("error", "ENFORCEMENT_RESOLUTION_INVARIANT_UNKNOWN", `Resolved invariant code is not declared: ${code}`, inputArg);
}
if (invariant.active !== (activeInvariantCodes.length > 0)) {
  add("error", "ENFORCEMENT_RESOLUTION_INVARIANT_STATE_INVALID", "Invariant active flag must match the declared active invariant codes.", inputArg);
}

const certification = isRecord(resolution.certification) ? resolution.certification : {};
const evidenceTypes = Array.isArray(resolution.evidence)
  ? resolution.evidence.filter(isRecord).map(entry => String(entry.evidence_type ?? "")).filter(Boolean)
  : [];
const expectedEvidenceComplete = requiredCertificationEvidence.every(required => evidenceTypes.includes(required));
const certificationRequested = resolution.resolved_level === "certify";
if (certification.requested !== certificationRequested || certification.evidence_complete !== expectedEvidenceComplete) {
  add("error", "ENFORCEMENT_RESOLUTION_CERTIFICATION_STATE_INVALID", "Certification state does not match resolved level and supplied evidence.", inputArg);
}
const expectedClaimAllowed = certificationRequested
  && certification.authorized === true
  && expectedEvidenceComplete
  && invariant.active !== true;
if (certification.claim_allowed !== expectedClaimAllowed) {
  add("critical", "ENFORCEMENT_RESOLUTION_CERTIFICATION_CLAIM_INVALID", "Certification claim allowance does not match authorization, evidence, and invariant state.", inputArg);
}

const expectedBlocking = invariant.active === true || (certificationRequested && (certification.authorized !== true || !expectedEvidenceComplete));
const expectedDecision = expectedBlocking
  ? "blocked"
  : resolution.resolved_level === "observe"
    ? "observe_only"
    : resolution.resolved_level === "warn"
      ? "warn_only"
      : resolution.resolved_level;
if (resolution.blocking !== expectedBlocking || resolution.decision !== expectedDecision) {
  add("critical", "ENFORCEMENT_RESOLUTION_DECISION_INVALID", "Resolved decision and blocking state do not match policy semantics.", inputArg, {
    expected_blocking: expectedBlocking,
    expected_decision: expectedDecision,
  });
}

if (!sha256Pattern.test(String(resolution.input_hash ?? ""))) {
  add("error", "ENFORCEMENT_RESOLUTION_INPUT_HASH_INVALID", "Resolved enforcement policy input_hash must be lowercase SHA-256.", inputArg);
}
const { output_hash: suppliedOutputHash, ...resolutionWithoutHash } = resolution;
const expectedOutputHash = canonicalHash(resolutionWithoutHash);
if (!sha256Pattern.test(String(suppliedOutputHash ?? "")) || suppliedOutputHash !== expectedOutputHash) {
  add("error", "ENFORCEMENT_RESOLUTION_HASH_MISMATCH", "Resolved enforcement policy output hash does not match canonical content.", inputArg, {
    expected: expectedOutputHash,
    actual: suppliedOutputHash,
  });
}

const hasErrors = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
const hasWarnings = issues.some(entry => entry.severity === "warning");
const validationWithoutHash = {
  artifact: "enforcement_policy_validation",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: hasErrors ? "failed" : hasWarnings ? "passed_with_warnings" : "passed",
  blocking: hasErrors,
  subject: resolution.subject ?? null,
  resolved_level: resolution.resolved_level ?? null,
  checks: {
    policy_vocabulary_valid: !issues.some(entry => entry.code.startsWith("ENFORCEMENT_POLICY_LEVEL") || entry.code.startsWith("ENFORCEMENT_POLICY_ALIAS")),
    subject_registry_valid: !issues.some(entry => entry.code.startsWith("ENFORCEMENT_POLICY_SUBJECT")),
    resolution_shape_valid: !issues.some(entry => entry.code.includes("REQUIRED_FIELD") || entry.code.includes("SHAPE_INVALID") || entry.code.includes("PROVENANCE_INVALID")),
    precedence_valid: !issues.some(entry => entry.code.includes("SOURCE_")),
    invariant_state_valid: !issues.some(entry => entry.code.includes("INVARIANT_")),
    certification_state_valid: !issues.some(entry => entry.code.includes("CERTIFICATION_")),
    hashes_valid: !issues.some(entry => entry.code.includes("_HASH_")),
  },
  issues,
  input_hash: canonicalHash({
    policy_version: policy.version ?? null,
    resolution_output_hash: resolution.output_hash ?? null,
  }),
};
const validation = {
  ...validationWithoutHash,
  output_hash: canonicalHash(validationWithoutHash),
};
writeYamlFile(path.join(root, outputPath), validation);

finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  subject: validation.subject,
  resolved_level: validation.resolved_level,
  status: validation.status,
  blocking: validation.blocking,
  output_hash: validation.output_hash,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: ROUTE_ID,
    evidence: [
      { evidence_type: "enforcement_policy_contract", path: policyRel, producer_route: ROUTE_ID },
      { evidence_type: "resolved_enforcement_policy", path: normalizeRelPath(path.relative(root, inputPath)), producer_route: "resolve_enforcement_policy", hash: resolution.output_hash ?? null },
      { evidence_type: "enforcement_policy_validation", path: outputPath, producer_route: ROUTE_ID, hash: validation.output_hash },
    ],
    summary: {
      subject: validation.subject,
      resolved_level: validation.resolved_level,
      status: validation.status,
      blocking: validation.blocking,
    },
  }),
});
