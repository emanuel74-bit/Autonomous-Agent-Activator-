import {
  asArray,
  canonicalHash,
  isJsonMap,
  issue,
  readExecutorRoutes,
  readYamlFile,
  type Issue,
  type JsonMap,
  type Severity,
} from "./lib/common.js";
import path from "node:path";

export const validationStatuses = ["passed", "passed_with_warnings", "failed", "blocked", "not_applicable"] as const;
export const validationSeverities = ["info", "warning", "error", "critical"] as const;
export const enforcementLevels = ["observe", "warn", "enforce", "certify"] as const;
export const machineDecisions = ["continue", "continue_with_warning", "observe_failure", "revise", "block", "not_applicable"] as const;

export type ValidationStatus = typeof validationStatuses[number];
export type EnforcementLevel = typeof enforcementLevels[number];
export type MachineDecision = typeof machineDecisions[number];

export interface ValidationResultV2 extends JsonMap {
  contract_version: "2.0";
  validation_id: string;
  validator_route_id: string;
  subject: JsonMap;
  status: ValidationStatus;
  severity: Severity;
  blocking: boolean;
  enforcement_level: EnforcementLevel;
  issues: JsonMap[];
  evidence_refs: JsonMap[];
  artifact_refs: JsonMap[];
  failure_codes: string[];
  remediation_hint: string;
  machine_decision: MachineDecision;
  timestamp: string;
  input_hash: string;
  output_hash: string;
}

const severityRank = new Map(validationSeverities.map((value, index) => [value, index]));
const sha256Pattern = /^[a-f0-9]{64}$/;

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function uniqueRecords(values: JsonMap[]): JsonMap[] {
  const seen = new Set<string>();
  const output: JsonMap[] = [];
  for (const value of values) {
    const key = canonicalHash(value);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(value);
  }
  return output;
}

function normalizeReferenceList(value: unknown, kind: "evidence" | "artifact", issues: Issue[]): JsonMap[] {
  if (!Array.isArray(value)) return [];
  const output: JsonMap[] = [];
  value.forEach((entry, index) => {
    if (typeof entry === "string" && entry.trim()) {
      output.push(kind === "evidence"
        ? { evidence_type: "runtime_artifact", path: entry.trim() }
        : { path: entry.trim() });
      return;
    }
    if (!isJsonMap(entry)) {
      issues.push(issue("error", `VALIDATION_RESULT_${kind.toUpperCase()}_REF_INVALID`, `${kind}_refs[${index}] must be an object or path string`));
      return;
    }
    if (typeof entry.path !== "string" || !entry.path.trim()) {
      issues.push(issue("error", `VALIDATION_RESULT_${kind.toUpperCase()}_PATH_INVALID`, `${kind}_refs[${index}].path must be a non-empty string`));
    }
    if (kind === "evidence" && (typeof entry.evidence_type !== "string" || !entry.evidence_type.trim())) {
      issues.push(issue("error", "VALIDATION_RESULT_EVIDENCE_TYPE_INVALID", `evidence_refs[${index}].evidence_type must be a non-empty string`));
    }
    output.push(entry);
  });
  return uniqueRecords(output);
}

export function normalizeEnforcementLevel(root: string, value: unknown, issues: Issue[]): EnforcementLevel {
  const supplied = typeof value === "string" && value.trim() ? value.trim() : "observe";
  const policy = readYamlFile(path.join(root, "policy", "conventions.enforcement-policy.yaml"));
  const order = asArray(policy?.sections?.enforcement_level_vocabulary?.order);
  if (enforcementLevels.includes(supplied as EnforcementLevel) && order.includes(supplied)) return supplied as EnforcementLevel;
  const mapped = policy?.sections?.compatibility_input_normalization?.mappings?.[supplied];
  if (typeof mapped === "string" && enforcementLevels.includes(mapped as EnforcementLevel)) return mapped as EnforcementLevel;
  issues.push(issue("error", "VALIDATION_RESULT_ENFORCEMENT_LEVEL_INVALID", `Unknown validation enforcement level: ${supplied}`));
  return "observe";
}

export function highestSeverity(entries: JsonMap[]): Severity {
  let selected: Severity = "info";
  for (const entry of entries) {
    const candidate = validationSeverities.includes(entry.severity as Severity) ? entry.severity as Severity : "info";
    if ((severityRank.get(candidate) ?? -1) > (severityRank.get(selected) ?? -1)) selected = candidate;
  }
  return selected;
}

export function deriveDecision(status: ValidationStatus, enforcementLevel: EnforcementLevel): { blocking: boolean; machineDecision: MachineDecision } {
  if (status === "passed") return { blocking: false, machineDecision: "continue" };
  if (status === "passed_with_warnings") return { blocking: false, machineDecision: "continue_with_warning" };
  if (status === "not_applicable") return { blocking: false, machineDecision: "not_applicable" };
  if (status === "blocked") return { blocking: true, machineDecision: "block" };
  if (enforcementLevel === "certify") return { blocking: true, machineDecision: "block" };
  if (enforcementLevel === "enforce") return { blocking: true, machineDecision: "revise" };
  return { blocking: false, machineDecision: "observe_failure" };
}

function normalizeIssues(value: unknown, fieldName: string, issues: Issue[]): JsonMap[] {
  if (!Array.isArray(value)) {
    issues.push(issue("error", "VALIDATION_RESULT_ISSUES_INVALID", `${fieldName} must be a list`));
    return [];
  }
  const output: JsonMap[] = [];
  value.forEach((entry, index) => {
    if (!isJsonMap(entry)) {
      issues.push(issue("error", "VALIDATION_RESULT_ISSUE_ENTRY_INVALID", `${fieldName}[${index}] must be an issue object`));
      return;
    }
    if (!validationSeverities.includes(entry.severity as Severity)) {
      issues.push(issue("error", "VALIDATION_RESULT_ISSUE_SEVERITY_INVALID", `${fieldName}[${index}].severity is invalid`));
    }
    if (typeof entry.code !== "string" || !entry.code.trim()) {
      issues.push(issue("error", "VALIDATION_RESULT_ISSUE_CODE_INVALID", `${fieldName}[${index}].code must be a non-empty string`));
    }
    if (typeof entry.message !== "string" || !entry.message.trim()) {
      issues.push(issue("error", "VALIDATION_RESULT_ISSUE_MESSAGE_INVALID", `${fieldName}[${index}].message must be a non-empty string`));
    }
    output.push(entry);
  });
  return output;
}

function fallbackSubject(validatorRouteId: string): JsonMap {
  return {
    subject_type: "validator_output",
    subject_id: validatorRouteId,
  };
}

function normalizeSubject(value: unknown, validatorRouteId: string, issues: Issue[]): JsonMap {
  if (value === undefined || value === null) return fallbackSubject(validatorRouteId);
  if (!isJsonMap(value)) {
    issues.push(issue("error", "VALIDATION_RESULT_SUBJECT_INVALID", "Validation result subject must be an object"));
    return fallbackSubject(validatorRouteId);
  }
  if (typeof value.subject_type !== "string" || !value.subject_type.trim() || typeof value.subject_id !== "string" || !value.subject_id.trim()) {
    issues.push(issue("error", "VALIDATION_RESULT_SUBJECT_INVALID", "Validation result subject requires subject_type and subject_id"));
  }
  return value;
}

function resolveValidatorRouteId(root: string, parsed: JsonMap, explicit: string | undefined, issues: Issue[]): string {
  const candidate = explicit
    ?? (typeof parsed.validator_route_id === "string" ? parsed.validator_route_id : undefined)
    ?? (typeof parsed.route_id === "string" ? parsed.route_id : undefined)
    ?? (typeof parsed.source_script_id === "string" ? parsed.source_script_id.replace(/-/g, "_") : undefined)
    ?? (typeof parsed.script_id === "string" ? parsed.script_id.replace(/-/g, "_") : undefined)
    ?? "";
  if (!candidate || !readExecutorRoutes(root).has(candidate)) {
    issues.push(issue("error", "VALIDATION_RESULT_VALIDATOR_ROUTE_INVALID", `Validator route must resolve in the central route map: ${candidate || "missing"}`));
  }
  return candidate;
}

function remediationHint(parsed: JsonMap, issueEntries: JsonMap[], failureCodes: string[]): string {
  if (typeof parsed.remediation_hint === "string" && parsed.remediation_hint.trim()) return parsed.remediation_hint.trim();
  const issueHint = issueEntries.find(entry => typeof entry.remediation_hint === "string" && entry.remediation_hint.trim());
  if (issueHint) return String(issueHint.remediation_hint).trim();
  return failureCodes.length
    ? `Resolve validation failures: ${failureCodes.join(", ")}.`
    : "No remediation required.";
}

function normalizeStatus(parsed: JsonMap, sourceIssues: JsonMap[], issues: Issue[]): ValidationStatus {
  if (typeof parsed.script_id === "string") {
    if (parsed.status !== "pass" && parsed.status !== "fail") {
      issues.push(issue("error", "VALIDATION_RESULT_SOURCE_STATUS_INVALID", "Legacy script status must be pass or fail"));
      return "failed";
    }
    if (parsed.status === "fail") return "failed";
    return sourceIssues.some(entry => entry.severity === "warning") ? "passed_with_warnings" : "passed";
  }
  if (!validationStatuses.includes(parsed.status as ValidationStatus)) {
    issues.push(issue("error", "VALIDATION_RESULT_STATUS_INVALID", `Validation status is invalid: ${String(parsed.status)}`));
    return "failed";
  }
  return parsed.status as ValidationStatus;
}

export function normalizeValidationResult(
  root: string,
  parsed: JsonMap,
  options: {
    validatorRouteId?: string;
    subject?: JsonMap;
    enforcementLevel?: string;
    missionId?: string;
    phaseId?: string;
    timestamp?: string;
  } = {},
): { result?: ValidationResultV2; issues: Issue[]; legacy: boolean } {
  const issues: Issue[] = [];
  if (parsed.contract_version === "2.0") {
    const directIssues = validateValidationResultV2(root, parsed);
    return {
      result: directIssues.some(entry => entry.severity === "error" || entry.severity === "critical")
        ? undefined
        : parsed as ValidationResultV2,
      issues: directIssues,
      legacy: false,
    };
  }

  const legacy = true;
  const validatorRouteId = resolveValidatorRouteId(root, parsed, options.validatorRouteId, issues);
  const sourceIssues = typeof parsed.script_id === "string"
    ? [
      ...normalizeIssues(parsed.errors, "errors", issues),
      ...normalizeIssues(parsed.warnings, "warnings", issues),
      ...normalizeIssues(parsed.info, "info", issues),
    ]
    : normalizeIssues(parsed.issues, "issues", issues);
  const status = normalizeStatus(parsed, sourceIssues, issues);
  const severity = highestSeverity(sourceIssues);
  const enforcementLevel = normalizeEnforcementLevel(root, options.enforcementLevel ?? parsed.enforcement_level, issues);
  if (enforcementLevel === "certify") {
    issues.push(issue("error", "VALIDATION_RESULT_LEGACY_CERTIFICATION_FORBIDDEN", "Certification rejects legacy-only validation results"));
  }
  const subject = normalizeSubject(options.subject ?? parsed.subject, validatorRouteId, issues);
  const failureCodes = uniqueStrings(sourceIssues
    .filter(entry => entry.severity === "error" || entry.severity === "critical")
    .map(entry => String(entry.code ?? ""))
    .filter(Boolean));
  const evidenceRefs = normalizeReferenceList(
    parsed.evidence_refs ?? parsed.evidence ?? parsed.summary?.evidence ?? parsed.summary?.validation_result?.evidence,
    "evidence",
    issues,
  );
  const artifactRefs = normalizeReferenceList(parsed.artifact_refs ?? parsed.outputs, "artifact", issues);
  const decision = deriveDecision(status, enforcementLevel);
  const timestamp = typeof parsed.timestamp === "string" && parsed.timestamp.trim()
    ? parsed.timestamp
    : options.timestamp ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(timestamp))) {
    issues.push(issue("error", "VALIDATION_RESULT_TIMESTAMP_INVALID", "Validation result timestamp must be ISO-8601"));
  }
  if (issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
    return { issues, legacy };
  }

  const normalizationInput = {
    source: parsed,
    validator_route_id: validatorRouteId,
    subject,
    enforcement_level: enforcementLevel,
    mission_id: options.missionId ?? parsed.mission_id ?? null,
    phase_id: options.phaseId ?? parsed.phase_id ?? null,
  };
  const withoutHash: JsonMap = {
    contract_version: "2.0",
    validation_id: typeof parsed.validation_id === "string" && parsed.validation_id.trim()
      ? parsed.validation_id.trim()
      : String(parsed.script_id).trim(),
    validator_route_id: validatorRouteId,
    subject,
    status,
    severity,
    blocking: decision.blocking,
    enforcement_level: enforcementLevel,
    issues: sourceIssues,
    evidence_refs: evidenceRefs,
    artifact_refs: artifactRefs,
    failure_codes: failureCodes,
    remediation_hint: remediationHint(parsed, sourceIssues, failureCodes),
    machine_decision: decision.machineDecision,
    timestamp,
    input_hash: canonicalHash(normalizationInput),
    ...((options.missionId ?? parsed.mission_id) ? { mission_id: options.missionId ?? parsed.mission_id } : {}),
    ...((options.phaseId ?? parsed.phase_id) ? { phase_id: options.phaseId ?? parsed.phase_id } : {}),
    ...(typeof parsed.script_id === "string" ? { source_script_id: parsed.script_id, source_status: parsed.status } : {}),
    ...(typeof parsed.source_script_id === "string" ? { source_script_id: parsed.source_script_id } : {}),
    ...(typeof parsed.source_status === "string" ? { source_status: parsed.source_status } : {}),
    ...(isJsonMap(parsed.summary) ? { summary: parsed.summary } : {}),
  };
  return {
    result: {
      ...withoutHash,
      output_hash: canonicalHash(withoutHash),
    } as ValidationResultV2,
    issues,
    legacy,
  };
}

export function validateValidationResultV2(root: string, parsed: JsonMap): Issue[] {
  const issues: Issue[] = [];
  const requiredFields = [
    "contract_version", "validation_id", "validator_route_id", "subject", "status", "severity",
    "blocking", "enforcement_level", "issues", "evidence_refs", "artifact_refs", "failure_codes",
    "remediation_hint", "machine_decision", "timestamp", "input_hash", "output_hash",
  ];
  for (const field of requiredFields) {
    if (!(field in parsed)) issues.push(issue("error", "VALIDATION_RESULT_V2_FIELD_MISSING", `Validation result v2 is missing required field ${field}`));
  }
  if (parsed.contract_version !== "2.0") issues.push(issue("error", "VALIDATION_RESULT_CONTRACT_VERSION_INVALID", "Validation result contract_version must be 2.0"));
  if (typeof parsed.validation_id !== "string" || !parsed.validation_id.trim()) issues.push(issue("error", "VALIDATION_RESULT_ID_INVALID", "validation_id must be a non-empty string"));
  const validatorRouteId = resolveValidatorRouteId(root, parsed, undefined, issues);
  normalizeSubject(parsed.subject, validatorRouteId, issues);
  const issueEntries = normalizeIssues(parsed.issues, "issues", issues);
  const status = validationStatuses.includes(parsed.status as ValidationStatus) ? parsed.status as ValidationStatus : "failed";
  if (!validationStatuses.includes(parsed.status as ValidationStatus)) issues.push(issue("error", "VALIDATION_RESULT_STATUS_INVALID", "Validation result status is invalid"));
  if (!validationSeverities.includes(parsed.severity as Severity)) issues.push(issue("error", "VALIDATION_RESULT_SEVERITY_INVALID", "Validation result severity is invalid"));
  const expectedSeverity = highestSeverity(issueEntries);
  if (parsed.severity !== expectedSeverity) {
    issues.push(issue("error", "VALIDATION_RESULT_SEVERITY_MISMATCH", "severity must match the highest issue severity"));
  }
  const hasWarning = issueEntries.some(entry => entry.severity === "warning");
  const hasFailure = issueEntries.some(entry => entry.severity === "error" || entry.severity === "critical");
  const statusMatchesIssues = status === "passed"
    ? !hasWarning && !hasFailure
    : status === "passed_with_warnings"
      ? hasWarning && !hasFailure
      : status === "failed" || status === "blocked"
        ? hasFailure
        : !hasWarning && !hasFailure;
  if (!statusMatchesIssues) {
    issues.push(issue("error", "VALIDATION_RESULT_STATUS_ISSUES_MISMATCH", "status must match the warning and failure issues present"));
  }
  const enforcementLevel = normalizeEnforcementLevel(root, parsed.enforcement_level, issues);
  if (typeof parsed.blocking !== "boolean") issues.push(issue("error", "VALIDATION_RESULT_BLOCKING_INVALID", "Validation result blocking must be boolean"));
  normalizeReferenceList(parsed.evidence_refs, "evidence", issues);
  normalizeReferenceList(parsed.artifact_refs, "artifact", issues);
  if (!Array.isArray(parsed.failure_codes) || parsed.failure_codes.some(entry => typeof entry !== "string" || !entry.trim())) {
    issues.push(issue("error", "VALIDATION_RESULT_FAILURE_CODES_INVALID", "failure_codes must be a string list"));
  }
  const expectedFailureCodes = uniqueStrings(issueEntries
    .filter(entry => entry.severity === "error" || entry.severity === "critical")
    .map(entry => String(entry.code ?? ""))
    .filter(Boolean));
  if (JSON.stringify(parsed.failure_codes ?? []) !== JSON.stringify(expectedFailureCodes)) {
    issues.push(issue("error", "VALIDATION_RESULT_FAILURE_CODES_MISMATCH", "failure_codes must match ordered unique error and critical issue codes"));
  }
  if (typeof parsed.remediation_hint !== "string" || !parsed.remediation_hint.trim()) {
    issues.push(issue("error", "VALIDATION_RESULT_REMEDIATION_HINT_INVALID", "remediation_hint must be a non-empty string"));
  }
  const expectedDecision = deriveDecision(status, enforcementLevel);
  if (parsed.blocking !== expectedDecision.blocking || parsed.machine_decision !== expectedDecision.machineDecision) {
    issues.push(issue("error", "VALIDATION_RESULT_MACHINE_DECISION_MISMATCH", "blocking and machine_decision do not match status and enforcement level"));
  }
  if (!Number.isFinite(Date.parse(String(parsed.timestamp ?? "")))) {
    issues.push(issue("error", "VALIDATION_RESULT_TIMESTAMP_INVALID", "timestamp must be ISO-8601"));
  }
  if (!sha256Pattern.test(String(parsed.input_hash ?? ""))) {
    issues.push(issue("error", "VALIDATION_RESULT_INPUT_HASH_INVALID", "input_hash must be lowercase SHA-256"));
  }
  const { output_hash: suppliedHash, ...withoutHash } = parsed;
  const expectedHash = canonicalHash(withoutHash);
  if (!sha256Pattern.test(String(suppliedHash ?? "")) || suppliedHash !== expectedHash) {
    issues.push(issue("error", "VALIDATION_RESULT_OUTPUT_HASH_MISMATCH", "output_hash does not match canonical validation result content"));
  }
  return issues;
}
