import fs from "node:fs";
import path from "node:path";
import {
  finish,
  getArg,
  issue,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
} from "./lib/common.js";
import { validateEvidenceStrengthArtifact } from "./evidence-strength-common.js";

const SCRIPT_ID = "validate-evidence-strength";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const manifestArg = getArg("manifest") ?? ".ai/reports/evidence-manifest.yaml";
const classificationArg = getArg("classification") ?? ".ai/evidence/evidence-strength-classification.yaml";
const manifestPath = path.isAbsolute(manifestArg) ? manifestArg : path.join(root, manifestArg);
const classificationPath = path.isAbsolute(classificationArg) ? classificationArg : path.join(root, classificationArg);
const outputPath = ".ai/evidence/evidence-strength-validation.yaml";

if (!fs.existsSync(manifestPath)) {
  issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_MISSING", `Evidence manifest does not exist: ${manifestArg}`));
}
if (!fs.existsSync(classificationPath)) {
  issues.push(issue("error", "EVIDENCE_STRENGTH_CLASSIFICATION_MISSING", `Evidence strength classification does not exist: ${classificationArg}`));
}

let manifest;
let classification;
if (issues.length === 0) {
  try {
    manifest = readYamlFile(manifestPath);
    classification = readYamlFile(classificationPath);
  } catch (error) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_INPUT_UNREADABLE", "Evidence strength validation inputs could not be parsed.", undefined, String(error)));
  }
}
if (manifest && classification) {
  issues.push(...validateEvidenceStrengthArtifact(root, manifest, classification));
}

const validationArtifact = {
  artifact: "evidence_strength_validation",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  status: issues.some(entry => entry.severity === "error" || entry.severity === "critical") ? "failed" : "passed",
  checked_manifest: manifestArg,
  checked_classification: classificationArg,
  classification_count: classification?.classification_count ?? 0,
  blocking: issues.some(entry => entry.severity === "error" || entry.severity === "critical"),
  failure_codes: issues
    .filter(entry => entry.severity === "error" || entry.severity === "critical")
    .map(entry => entry.code),
};
writeYamlFile(path.join(root, outputPath), validationArtifact);

finish(SCRIPT_ID, issues, [
  outputPath,
  ".ai/validation/validate-evidence-strength.result.yaml",
], validationArtifact);
