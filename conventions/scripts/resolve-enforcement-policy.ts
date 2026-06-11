import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  finish,
  getArg,
  issue,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "resolve-enforcement-policy";
const ROUTE_ID = "resolve_enforcement_policy";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/policy/enforcement-policy.yaml";
const validationPath = ".ai/validation/resolve-enforcement-policy.result.yaml";
const policyPath = path.join(root, "policy", "conventions.enforcement-policy.yaml");

function isRecord(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => entry.trim());
}

function csvArg(name: string): string[] {
  const raw = getArg(name);
  if (!raw) return [];
  return [...new Set(raw.split(",").map(entry => entry.trim()).filter(Boolean))].sort();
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

function parseBoolean(name: string): boolean {
  const raw = getArg(name);
  if (raw === undefined) return false;
  if (raw === "true") return true;
  if (raw === "false") return false;
  issues.push(issue("error", "ENFORCEMENT_CERTIFICATION_AUTHORIZATION_INVALID", `--${name} must be true or false.`));
  return false;
}

if (!fs.existsSync(policyPath)) {
  issues.push(issue("critical", "ENFORCEMENT_POLICY_MISSING", "Universal enforcement policy contract is missing.", "policy/conventions.enforcement-policy.yaml"));
  finish(SCRIPT_ID, issues, [validationPath], {
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, { route_id: ROUTE_ID }),
  });
}

let policyDoc: JsonMap = {};
try {
  policyDoc = readYamlFile(policyPath);
} catch (error) {
  issues.push(issue("critical", "ENFORCEMENT_POLICY_UNREADABLE", "Universal enforcement policy contract could not be parsed.", "policy/conventions.enforcement-policy.yaml", String(error)));
  finish(SCRIPT_ID, issues, [validationPath], {
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, { route_id: ROUTE_ID }),
  });
}

const sections = isRecord(policyDoc.sections) ? policyDoc.sections : {};
const vocabulary = isRecord(sections.enforcement_level_vocabulary) ? sections.enforcement_level_vocabulary : {};
const levels = isRecord(vocabulary.levels) ? vocabulary.levels : {};
const canonicalLevels = stringList(vocabulary.order);
const aliases = isRecord(sections.compatibility_input_normalization)
  && isRecord(sections.compatibility_input_normalization.mappings)
  ? sections.compatibility_input_normalization.mappings
  : {};
const subjects = isRecord(sections.enforcement_subject_registry) ? sections.enforcement_subject_registry : {};
const invariantRecords = Array.isArray(sections.invariant_fail_closed_conditions) ? sections.invariant_fail_closed_conditions : [];
const knownInvariants = new Set(
  invariantRecords
    .filter(isRecord)
    .map(entry => typeof entry.code === "string" ? entry.code : "")
    .filter(Boolean),
);
const certificationPolicy = isRecord(sections.certification_authorization) ? sections.certification_authorization : {};
const requiredCertificationEvidence = stringList(certificationPolicy.required_evidence);

function normalizeLevel(value: string | undefined, source: string): { supplied: string; normalized: string; rank: number } | undefined {
  if (!value) return undefined;
  const normalized = canonicalLevels.includes(value)
    ? value
    : typeof aliases[value] === "string"
      ? aliases[value]
      : "";
  if (!canonicalLevels.includes(normalized)) {
    issues.push(issue("error", "ENFORCEMENT_LEVEL_UNKNOWN", `Unknown enforcement level from ${source}: ${value}`, "policy/conventions.enforcement-policy.yaml", { source, value }));
    return undefined;
  }
  const rank = Number(isRecord(levels[normalized]) ? levels[normalized].rank : NaN);
  if (!Number.isFinite(rank)) {
    issues.push(issue("critical", "ENFORCEMENT_LEVEL_RANK_INVALID", `Canonical enforcement level has no numeric rank: ${normalized}`, "policy/conventions.enforcement-policy.yaml"));
    return undefined;
  }
  return { supplied: value, normalized, rank };
}

const subject = getArg("subject") ?? getArg("enforcement-subject");
if (!subject) {
  issues.push(issue("error", "ENFORCEMENT_SUBJECT_MISSING", "Enforcement policy resolution requires --subject <enforcement subject>."));
}
const subjectRecord = subject && isRecord(subjects[subject]) ? subjects[subject] : undefined;
if (subject && !subjectRecord) {
  issues.push(issue("error", "ENFORCEMENT_SUBJECT_UNKNOWN", `Enforcement subject is not declared: ${subject}`, "policy/conventions.enforcement-policy.yaml"));
}

const requestedRaw = getArg("requested-level");
const missionRaw = getArg("mission-enforcement-level");
const minimumRaw = getArg("subject-minimum-level");
const defaultRaw = subjectRecord && typeof subjectRecord.default_level === "string" ? subjectRecord.default_level : undefined;
const sourceInputs = [
  { source: "subject_minimum_level", value: minimumRaw },
  { source: "mission_enforcement_level", value: missionRaw },
  { source: "requested_enforcement_level", value: requestedRaw },
  { source: "subject_default_level", value: defaultRaw },
];
const normalizedSources = sourceInputs
  .map(entry => ({ source: entry.source, resolved: normalizeLevel(entry.value, entry.source) }))
  .filter((entry): entry is { source: string; resolved: { supplied: string; normalized: string; rank: number } } => Boolean(entry.resolved));
const selectedSource = normalizedSources.reduce<typeof normalizedSources[number] | undefined>(
  (selected, entry) => !selected || entry.resolved.rank > selected.resolved.rank ? entry : selected,
  undefined,
);

const invariantFailures = csvArg("invariant-failures");
for (const code of invariantFailures) {
  if (!knownInvariants.has(code)) {
    issues.push(issue("error", "ENFORCEMENT_INVARIANT_UNKNOWN", `Unknown invariant fail-closed code: ${code}`, "policy/conventions.enforcement-policy.yaml"));
  }
}

const certificationAuthorized = parseBoolean("certification-authorized");
const suppliedCertificationEvidence = csvArg("certification-evidence");
const evidenceComplete = requiredCertificationEvidence.every(required => suppliedCertificationEvidence.includes(required));
const hasInputErrors = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
if (!selectedSource) {
  issues.push(issue("critical", "ENFORCEMENT_LEVEL_UNRESOLVED", "No canonical enforcement level could be resolved."));
}

if (issues.some(entry => entry.severity === "error" || entry.severity === "critical") || !subject || !subjectRecord || !selectedSource) {
  finish(SCRIPT_ID, issues, [validationPath], {
    subject: subject ?? null,
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, { route_id: ROUTE_ID }),
  });
}

const resolvedLevel = selectedSource.resolved.normalized;
const certificationRequested = resolvedLevel === "certify";
if (certificationRequested && !certificationAuthorized) {
  issues.push(issue("critical", "ENFORCEMENT_CERTIFICATION_UNAUTHORIZED", "Certification enforcement requires declared certification authorization."));
}
if (certificationRequested && !evidenceComplete) {
  issues.push(issue("critical", "ENFORCEMENT_CERTIFICATION_EVIDENCE_INCOMPLETE", "Certification enforcement requires all declared certification evidence.", undefined, {
    missing: requiredCertificationEvidence.filter(required => !suppliedCertificationEvidence.includes(required)),
  }));
}

const invariantActive = invariantFailures.length > 0 && !hasInputErrors;
const certificationBlocked = certificationRequested && (!certificationAuthorized || !evidenceComplete);
const blocking = invariantActive || certificationBlocked;
const decision = blocking
  ? "blocked"
  : resolvedLevel === "observe"
    ? "observe_only"
    : resolvedLevel === "warn"
      ? "warn_only"
      : resolvedLevel;
const levelSources = normalizedSources.map(entry => ({
  source: entry.source,
  supplied_value: entry.resolved.supplied,
  normalized_level: entry.resolved.normalized,
  rank: entry.resolved.rank,
  selected: entry.source === selectedSource.source,
}));
const reasons = [
  `selected_${selectedSource.source}:${resolvedLevel}`,
  ...invariantFailures.map(code => `invariant_fail_closed:${code}`),
  ...(certificationRequested && !certificationAuthorized ? ["certification_authorization_missing"] : []),
  ...(certificationRequested && !evidenceComplete ? ["certification_evidence_incomplete"] : []),
];
const evidence = suppliedCertificationEvidence.map(evidenceType => ({ evidence_type: evidenceType }));
const input = {
  subject,
  requested_level: requestedRaw ?? null,
  mission_enforcement_level: missionRaw ?? null,
  subject_minimum_level: minimumRaw ?? null,
  invariant_failure_codes: invariantFailures,
  certification_authorized: certificationAuthorized,
  certification_evidence: suppliedCertificationEvidence,
};
const resolvedWithoutHash = {
  artifact: "resolved_enforcement_policy",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  policy_version: String(policyDoc.version ?? "unknown"),
  subject,
  subject_authority: String(subjectRecord.authority),
  requested_level: requestedRaw ? normalizeLevel(requestedRaw, "requested_enforcement_level")?.normalized ?? null : null,
  resolved_level: resolvedLevel,
  level_sources: levelSources,
  decision,
  blocking,
  invariant_fail_closed: {
    active: invariantActive,
    codes: invariantFailures,
  },
  certification: {
    requested: certificationRequested,
    authorized: certificationAuthorized,
    evidence_complete: evidenceComplete,
    claim_allowed: certificationRequested && certificationAuthorized && evidenceComplete && !invariantActive,
  },
  reasons,
  evidence,
  input_hash: canonicalHash(input),
  ...(getArg("mission-id") ? { mission_id: getArg("mission-id") } : {}),
  ...(getArg("phase-id") ? { phase_id: getArg("phase-id") } : {}),
  ...(minimumRaw ? { subject_minimum_level: normalizeLevel(minimumRaw, "subject_minimum_level")?.normalized } : {}),
  ...(missionRaw ? { mission_enforcement_level: normalizeLevel(missionRaw, "mission_enforcement_level")?.normalized } : {}),
};
const resolved = {
  ...resolvedWithoutHash,
  output_hash: canonicalHash(resolvedWithoutHash),
};

writeYamlFile(path.join(root, outputPath), resolved);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  subject,
  resolved_level: resolvedLevel,
  decision,
  blocking,
  output_hash: resolved.output_hash,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: ROUTE_ID,
    mission_id: getArg("mission-id"),
    phase_id: getArg("phase-id"),
    evidence: [
      { evidence_type: "enforcement_policy_contract", path: "policy/conventions.enforcement-policy.yaml", producer_route: ROUTE_ID },
      { evidence_type: "resolved_enforcement_policy", path: outputPath, producer_route: ROUTE_ID, hash: resolved.output_hash },
    ],
    summary: { subject, resolved_level: resolvedLevel, decision, blocking },
  }),
});
