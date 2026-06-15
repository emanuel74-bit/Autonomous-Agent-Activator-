import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  canonicalHash,
  isJsonMap,
  issue,
  readExecutorRoutes,
  readYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

export const evidenceStrengths = ["weak", "medium", "strong", "conclusive"] as const;
export type EvidenceStrength = typeof evidenceStrengths[number];

export interface EvidenceStrengthClassification extends JsonMap {
  evidence_id: string;
  path: string;
  source_type: string;
  strength: EvidenceStrength;
  satisfied_signals: string[];
  missing_signals: string[];
  limiting_factors: string[];
  producer_route_id: string | null;
  content_sha256: string | null;
  classification_hash: string;
}

const successfulStatuses = new Set([
  "allow",
  "allowed",
  "certified",
  "collected",
  "complete",
  "completed",
  "continue",
  "continue_with_warning",
  "pass",
  "passed",
  "passed_with_warnings",
  "prepared",
  "success",
  "succeeded",
  "validated",
]);
const directSourceTypes = new Set([
  "validation",
  "gate",
  "handoff",
  "revision",
  "topology",
  "scoring",
  "policy",
  "source_artifact",
  "prompt_contract",
  "context",
  "telemetry",
  "certification",
]);
const conclusiveSourceTypes = new Set(["validation", "certification"]);
const sha256Pattern = /^[a-f0-9]{64}$/;

function contentSha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numericValue(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function loadEvidenceDocument(filePath: string): JsonMap {
  if (!fs.existsSync(filePath) || !/\.(ya?ml|json)$/i.test(filePath)) return {};
  try {
    return readYamlFile(filePath);
  } catch {
    return {};
  }
}

function addSignal(target: string[], condition: boolean, signal: string): void {
  if (condition) target.push(signal);
}

export function strengthRank(strength: EvidenceStrength): number {
  return evidenceStrengths.indexOf(strength);
}

export function classifyEvidenceEntry(root: string, entry: JsonMap): EvidenceStrengthClassification {
  const evidencePath = stringValue(entry.path) ?? "";
  const absolutePath = evidencePath ? path.join(root, evidencePath) : "";
  const pathExists = Boolean(absolutePath) && fs.existsSync(absolutePath);
  const actualHash = pathExists ? contentSha256(absolutePath) : null;
  const suppliedHash = stringValue(entry.content_sha256) ?? null;
  const hashMatches = Boolean(actualHash && suppliedHash && sha256Pattern.test(suppliedHash) && actualHash === suppliedHash);
  const schemaValid = entry.manifest_entry_schema === "evidence_manifest_v2_entry";
  const producerVerified = entry.producer_verified === true;
  const producerRouteId = stringValue(entry.producer_route_id) ?? null;
  const routeKnown = Boolean(producerRouteId && readExecutorRoutes(root).has(producerRouteId));
  const routeProduced = entry.route_produced === true;
  const sourceType = stringValue(entry.source_type) ?? "unknown";
  const direct = directSourceTypes.has(sourceType);
  const statusSuccessful = successfulStatuses.has(String(entry.status ?? "").toLowerCase());
  const nonBlocking = entry.blocking !== true
    && entry.validation_result?.blocking !== true
    && entry.dry_run_certification?.blocking_decision !== true;
  const document = loadEvidenceDocument(absolutePath);
  const executionMode = stringValue(document.execution_mode)
    ?? stringValue(document.certification?.execution_mode)
    ?? stringValue(document.summary?.execution_mode);
  const enforcementLevel = stringValue(document.enforcement_level)
    ?? stringValue(document.enforcement_mode)
    ?? stringValue(document.validation_result?.enforcement_level);
  const independentlyValidated = document.replay_validated === true
    || document.independent_validation_passed === true
    || document.replay?.status === "passed"
    || document.validation_result?.machine_decision === "continue";
  const incompleteCount = numericValue(
    document.incomplete_scenario_count,
    document.summary?.incomplete_scenario_count,
  );
  const failedCount = numericValue(
    document.failed_scenario_count,
    document.summary?.failed_scenario_count,
  );

  const mediumRequirements: Array<[string, boolean]> = [
    ["evidence_path_exists", pathExists],
    ["content_sha256_matches_artifact", hashMatches],
    ["manifest_entry_schema_valid", schemaValid],
    ["producer_verified", producerVerified],
  ];
  const strongRequirements: Array<[string, boolean]> = [
    ...mediumRequirements,
    ["producer_route_resolves", routeKnown],
    ["route_produced", routeProduced],
    ["source_type_is_direct", direct],
    ["status_is_successful", statusSuccessful],
    ["evidence_is_non_blocking", nonBlocking],
  ];
  const conclusiveRequirements: Array<[string, boolean]> = [
    ...strongRequirements,
    ["source_type_supports_conclusive_proof", conclusiveSourceTypes.has(sourceType)],
    ["execution_mode_is_real", executionMode === "real"],
    ["enforcement_level_is_certify", enforcementLevel === "certify"],
    ["replay_or_independent_validation_passed", independentlyValidated],
    ["required_scenarios_complete", incompleteCount === 0 && failedCount === 0],
  ];
  const medium = mediumRequirements.every(([, satisfied]) => satisfied);
  const strong = strongRequirements.every(([, satisfied]) => satisfied);
  const conclusive = conclusiveRequirements.every(([, satisfied]) => satisfied);
  const strength: EvidenceStrength = conclusive ? "conclusive" : strong ? "strong" : medium ? "medium" : "weak";
  const requirements = strength === "conclusive"
    ? conclusiveRequirements
    : strength === "strong"
      ? strongRequirements
      : mediumRequirements;
  const allSignals = new Map<string, boolean>();
  for (const [signal, satisfied] of conclusiveRequirements) allSignals.set(signal, satisfied);
  const satisfiedSignals: string[] = [];
  const missingSignals: string[] = [];
  for (const [signal, satisfied] of allSignals) addSignal(satisfied ? satisfiedSignals : missingSignals, true, signal);
  const limitingFactors = requirements
    .filter(([, satisfied]) => !satisfied)
    .map(([signal]) => signal);
  if (!direct && medium) limitingFactors.push("derivative_source_capped_at_medium");
  if (sourceType === "certification" && executionMode !== "real") {
    limitingFactors.push("artifact_presence_or_observe_certification_not_conclusive");
  }
  const withoutHash: JsonMap = {
    evidence_id: stringValue(entry.evidence_id) ?? evidencePath.replace(/[^A-Za-z0-9]+/g, "_"),
    path: evidencePath,
    source_type: sourceType,
    strength,
    satisfied_signals: [...new Set(satisfiedSignals)].sort(),
    missing_signals: [...new Set(missingSignals)].sort(),
    limiting_factors: [...new Set(limitingFactors)].sort(),
    producer_route_id: producerRouteId,
    content_sha256: suppliedHash,
  };
  return {
    ...withoutHash,
    classification_hash: canonicalHash(withoutHash),
  } as EvidenceStrengthClassification;
}

export function buildEvidenceStrengthArtifact(
  root: string,
  manifest: JsonMap,
  options: { timestamp?: string } = {},
): { artifact?: JsonMap; issues: Issue[] } {
  const issues: Issue[] = [];
  if (manifest.artifact !== "evidence_manifest_v2" || manifest.schema_version !== "2.0") {
    issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_SCHEMA_INVALID", "Evidence strength classification requires evidence_manifest_v2 schema_version 2.0."));
  }
  if (!Array.isArray(manifest.entries)) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_ENTRIES_INVALID", "Evidence manifest entries must be a list."));
    return { issues };
  }
  const entries = manifest.entries
    .filter(isJsonMap);
  if (issues.some(entry => entry.severity === "error" || entry.severity === "critical")) return { issues };
  const classifications = entries
    .map(entry => classifyEvidenceEntry(root, entry))
    .sort((left, right) => left.path.localeCompare(right.path));
  const strengthCounts = Object.fromEntries(evidenceStrengths.map(strength => [
    strength,
    classifications.filter(entry => entry.strength === strength).length,
  ]));
  const manifestHash = canonicalHash(manifest);
  const withoutHash: JsonMap = {
    artifact: "evidence_strength_classification",
    schema_version: "1.0",
    generated_by: "classify-evidence-strength",
    evidence_manifest: ".ai/reports/evidence-manifest.yaml",
    manifest_hash: manifestHash,
    classification_count: classifications.length,
    classifications,
    strength_counts: strengthCounts,
    timestamp: options.timestamp ?? new Date().toISOString(),
    input_hash: canonicalHash({ manifest_hash: manifestHash }),
  };
  return {
    artifact: {
      ...withoutHash,
      output_hash: canonicalHash(withoutHash),
    },
    issues,
  };
}

export function validateEvidenceStrengthArtifact(root: string, manifest: JsonMap, artifact: JsonMap): Issue[] {
  const issues: Issue[] = [];
  const requiredFields = [
    "artifact", "schema_version", "generated_by", "evidence_manifest", "manifest_hash",
    "classification_count", "classifications", "strength_counts", "timestamp", "input_hash", "output_hash",
  ];
  for (const field of requiredFields) {
    if (!(field in artifact)) issues.push(issue("error", "EVIDENCE_STRENGTH_FIELD_MISSING", `Evidence strength artifact is missing required field ${field}.`));
  }
  if (artifact.artifact !== "evidence_strength_classification" || artifact.schema_version !== "1.0") {
    issues.push(issue("error", "EVIDENCE_STRENGTH_ARTIFACT_SHAPE_INVALID", "Evidence strength artifact identity or schema version is invalid."));
  }
  if (artifact.generated_by !== "classify-evidence-strength") {
    issues.push(issue("error", "EVIDENCE_STRENGTH_PROVENANCE_INVALID", "Evidence strength artifact must be generated by classify-evidence-strength."));
  }
  if (artifact.manifest_hash !== canonicalHash(manifest)) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_HASH_MISMATCH", "Evidence strength artifact is not linked to the current evidence manifest."));
  }
  const classifications = Array.isArray(artifact.classifications) ? artifact.classifications.filter(isJsonMap) : [];
  if (!Array.isArray(artifact.classifications)) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_CLASSIFICATIONS_INVALID", "Evidence strength classifications must be a list."));
  }
  if (artifact.classification_count !== classifications.length) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_COUNT_MISMATCH", "classification_count must match the classifications list."));
  }
  const manifestEntries = Array.isArray(manifest.entries) ? manifest.entries.filter(isJsonMap) : [];
  const manifestByPath = new Map(manifestEntries.map(entry => [String(entry.path ?? ""), entry]));
  const classifiedPaths = classifications.map(entry => String(entry.path ?? ""));
  if (new Set(classifiedPaths).size !== classifiedPaths.length) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_DUPLICATE_CLASSIFICATION", "Each evidence path must have exactly one strength classification."));
  }
  const missingPaths = [...manifestByPath.keys()].filter(manifestPath => !classifiedPaths.includes(manifestPath));
  const unexpectedPaths = classifiedPaths.filter(classificationPath => !manifestByPath.has(classificationPath));
  if (missingPaths.length > 0 || unexpectedPaths.length > 0 || classifications.length !== manifestEntries.length) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_COVERAGE_MISMATCH", "Evidence strength classifications must cover every manifest entry exactly once.", undefined, {
      missing_paths: missingPaths,
      unexpected_paths: unexpectedPaths,
    }));
  }
  for (const classification of classifications) {
    const classificationPath = String(classification.path ?? "");
    const manifestEntry = manifestByPath.get(classificationPath);
    if (!manifestEntry) {
      issues.push(issue("error", "EVIDENCE_STRENGTH_ENTRY_NOT_IN_MANIFEST", `Classified evidence is not present in the manifest: ${classificationPath}`));
      continue;
    }
    const expected = classifyEvidenceEntry(root, manifestEntry);
    if (canonicalHash(classification) !== canonicalHash(expected)) {
      issues.push(issue("error", "EVIDENCE_STRENGTH_CLASSIFICATION_MISMATCH", `Evidence strength classification does not match deterministic signals: ${classificationPath}`));
    }
  }
  const { output_hash: suppliedHash, ...withoutHash } = artifact;
  if (suppliedHash !== canonicalHash(withoutHash)) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_OUTPUT_HASH_MISMATCH", "Evidence strength output_hash does not match canonical artifact content."));
  }
  return issues;
}

export function loadClaimStrengthPolicy(root: string): {
  claimTypeDefaults: JsonMap;
  claimStrengths: JsonMap;
  acceptedStrengths: JsonMap;
} {
  const policy = readYamlFile(path.join(root, "reports", "conventions.claim-evidence-strength.yaml"));
  return {
    claimTypeDefaults: isJsonMap(policy.sections?.claim_type_defaults) ? policy.sections.claim_type_defaults : {},
    claimStrengths: isJsonMap(policy.sections?.claim_strength_vocabulary) ? policy.sections.claim_strength_vocabulary : {},
    acceptedStrengths: isJsonMap(policy.sections?.minimum_strength_matrix) ? policy.sections.minimum_strength_matrix : {},
  };
}
