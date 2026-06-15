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
import { buildEvidenceStrengthArtifact } from "./evidence-strength-common.js";

const SCRIPT_ID = "classify-evidence-strength";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const manifestArg = getArg("manifest") ?? ".ai/reports/evidence-manifest.yaml";
const manifestPath = path.isAbsolute(manifestArg) ? manifestArg : path.join(root, manifestArg);
const outputPath = ".ai/evidence/evidence-strength-classification.yaml";

let manifest;
if (!fs.existsSync(manifestPath)) {
  issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_MISSING", `Evidence manifest does not exist: ${manifestArg}`));
} else {
  try {
    manifest = readYamlFile(manifestPath);
  } catch (error) {
    issues.push(issue("error", "EVIDENCE_STRENGTH_MANIFEST_UNREADABLE", `Evidence manifest could not be parsed: ${manifestArg}`, manifestArg, String(error)));
  }
}

const built = manifest
  ? buildEvidenceStrengthArtifact(root, manifest, {
    timestamp: getArg("timestamp"),
  })
  : { issues: [] };
issues.push(...built.issues);
if (built.artifact && !issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  writeYamlFile(path.join(root, outputPath), built.artifact);
}

finish(SCRIPT_ID, issues, [
  ...(built.artifact ? [outputPath] : []),
  ".ai/validation/classify-evidence-strength.result.yaml",
], {
  classification_path: built.artifact ? outputPath : null,
  classification_count: built.artifact?.classification_count ?? 0,
  strength_counts: built.artifact?.strength_counts ?? {},
  output_hash: built.artifact?.output_hash ?? null,
});
