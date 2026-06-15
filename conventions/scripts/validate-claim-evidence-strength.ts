import fs from "node:fs";
import path from "node:path";
import {
  canonicalHash,
  finish,
  getArg,
  isJsonMap,
  issue,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";
import {
  evidenceStrengths,
  loadClaimStrengthPolicy,
  strengthRank,
  type EvidenceStrength,
} from "./evidence-strength-common.js";

const SCRIPT_ID = "validate-claim-evidence-strength";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const reportArg = getArg("report") ?? ".ai/reports/final-mission-report.yaml";
const manifestArg = getArg("manifest") ?? ".ai/reports/evidence-manifest.yaml";
const classificationArg = getArg("classification") ?? ".ai/evidence/evidence-strength-classification.yaml";
const outputPath = ".ai/reports/claim-evidence-strength-validation.yaml";

function resolveInput(input: string): string {
  return path.isAbsolute(input) ? input : path.join(root, input);
}

const inputs = [
  { name: "report", arg: reportArg },
  { name: "manifest", arg: manifestArg },
  { name: "classification", arg: classificationArg },
];
for (const input of inputs) {
  if (!fs.existsSync(resolveInput(input.arg))) {
    issues.push(issue("error", "CLAIM_EVIDENCE_STRENGTH_INPUT_MISSING", `Claim evidence strength ${input.name} input does not exist: ${input.arg}`));
  }
}

let report: JsonMap = {};
let manifest: JsonMap = {};
let classification: JsonMap = {};
if (issues.length === 0) {
  try {
    report = readYamlFile(resolveInput(reportArg));
    manifest = readYamlFile(resolveInput(manifestArg));
    classification = readYamlFile(resolveInput(classificationArg));
  } catch (error) {
    issues.push(issue("error", "CLAIM_EVIDENCE_STRENGTH_INPUT_UNREADABLE", "Claim evidence strength inputs could not be parsed.", undefined, String(error)));
  }
}

const policy = loadClaimStrengthPolicy(root);
const manifestPaths = new Set(
  Array.isArray(manifest.entries)
    ? manifest.entries.filter(isJsonMap).map(entry => String(entry.path ?? ""))
    : [],
);
const classificationByPath = new Map<string, JsonMap>(
  Array.isArray(classification.classifications)
    ? classification.classifications
      .filter(isJsonMap)
      .map(entry => [String(entry.path ?? ""), entry] as [string, JsonMap])
    : [],
);
const claims = Array.isArray(report.report_claims) ? report.report_claims.filter(isJsonMap) : [];
if (!Array.isArray(report.report_claims)) {
  issues.push(issue("error", "CLAIM_EVIDENCE_STRENGTH_CLAIMS_INVALID", "Report claims must be a list."));
}

const claimResults: JsonMap[] = [];
for (const claim of claims) {
  const claimId = String(claim.claim_id ?? "unknown_claim");
  const claimType = String(claim.claim_type ?? "unknown");
  if (claim.claim_status === "not_applicable") {
    claimResults.push({
      claim_id: claimId,
      claim_type: claimType,
      claim_strength: null,
      required_evidence_strength: null,
      strongest_evidence_strength: null,
      strength_validation_status: "not_applicable",
      evidence_refs: [],
      insufficient_evidence_refs: [],
    });
    continue;
  }
  const defaultClaimStrength = String(policy.claimTypeDefaults[claimType] ?? policy.claimTypeDefaults.unknown ?? "informational");
  const claimStrength = String(claim.claim_strength ?? defaultClaimStrength);
  const strengthPolicy = isJsonMap(policy.claimStrengths[claimStrength]) ? policy.claimStrengths[claimStrength] : {};
  const requiredStrength = String(claim.required_evidence_strength ?? strengthPolicy.minimum_evidence_strength ?? "weak") as EvidenceStrength;
  if (!evidenceStrengths.includes(requiredStrength)) {
    issues.push(issue("error", "CLAIM_REQUIRED_EVIDENCE_STRENGTH_INVALID", `Claim has invalid required evidence strength: ${claimId}`));
    continue;
  }
  const refs = Array.isArray(claim.evidence_refs)
    ? claim.evidence_refs.filter((entry): entry is string => typeof entry === "string")
    : [];
  const classifiedRefs = refs.map(ref => ({
    ref,
    in_manifest: manifestPaths.has(ref),
    classification: classificationByPath.get(ref),
  }));
  const strengths = classifiedRefs
    .map(entry => entry.classification?.strength)
    .filter((value): value is EvidenceStrength => evidenceStrengths.includes(value as EvidenceStrength));
  const strongest = strengths.reduce<EvidenceStrength | null>((selected, value) =>
    selected === null || strengthRank(value) > strengthRank(selected) ? value : selected, null);
  const insufficientRefs = classifiedRefs
    .filter(entry => !entry.in_manifest
      || !entry.classification
      || !evidenceStrengths.includes(entry.classification.strength as EvidenceStrength)
      || strengthRank(entry.classification.strength as EvidenceStrength) < strengthRank(requiredStrength))
    .map(entry => entry.ref);
  const passed = refs.length > 0
    && classifiedRefs.every(entry => entry.in_manifest && Boolean(entry.classification))
    && strongest !== null
    && strengthRank(strongest) >= strengthRank(requiredStrength);
  if (!passed) {
    issues.push(issue("warning", "CLAIM_EVIDENCE_STRENGTH_INSUFFICIENT", `Claim ${claimId} lacks ${requiredStrength} evidence during observe rollout.`, reportArg, {
      claim_id: claimId,
      claim_type: claimType,
      claim_strength: claimStrength,
      required_evidence_strength: requiredStrength,
      strongest_evidence_strength: strongest,
      insufficient_evidence_refs: insufficientRefs,
    }));
  }
  claimResults.push({
    claim_id: claimId,
    claim_type: claimType,
    claim_strength: claimStrength,
    required_evidence_strength: requiredStrength,
    strongest_evidence_strength: strongest,
    strength_validation_status: passed ? "passed" : "failed",
    evidence_refs: refs,
    insufficient_evidence_refs: insufficientRefs,
  });
}

const withoutHash: JsonMap = {
  artifact: "claim_evidence_strength_validation",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  rollout_mode: "observe",
  requested_enforcement_level: getArg("enforcement-level") ?? "observe",
  effective_enforcement_level: "observe",
  status: issues.some(entry => entry.severity === "error" || entry.severity === "critical")
    ? "failed"
    : issues.some(entry => entry.severity === "warning")
      ? "passed_with_warnings"
      : "passed",
  blocking: issues.some(entry => entry.severity === "error" || entry.severity === "critical"),
  report: reportArg,
  evidence_manifest: manifestArg,
  evidence_strength_classification: classificationArg,
  claim_count: claimResults.length,
  passed_claim_count: claimResults.filter(entry => entry.strength_validation_status === "passed").length,
  failed_claim_count: claimResults.filter(entry => entry.strength_validation_status === "failed").length,
  not_applicable_claim_count: claimResults.filter(entry => entry.strength_validation_status === "not_applicable").length,
  claim_results: claimResults,
  input_hash: canonicalHash({
    report,
    manifest_hash: classification.manifest_hash ?? null,
    classification_hash: classification.output_hash ?? null,
  }),
};
const validationArtifact = {
  ...withoutHash,
  output_hash: canonicalHash(withoutHash),
};
if (!issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  writeYamlFile(path.join(root, outputPath), validationArtifact);
}

finish(SCRIPT_ID, issues, [
  ...(!issues.some(entry => entry.severity === "error" || entry.severity === "critical") ? [outputPath] : []),
  ".ai/validation/validate-claim-evidence-strength.result.yaml",
], validationArtifact);
